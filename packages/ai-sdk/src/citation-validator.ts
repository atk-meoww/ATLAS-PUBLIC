import type { AiCodeAnswerPayload } from '@atlas/contracts';
import type { CodeCitation } from '@atlas/shared-types';
import { redactSensitiveContent } from './redaction';

export interface RetrievedChunkReference {
  repositoryFullName: string;
  branch: string;
  commitSha: string;
  filePath: string;
  startLine: number;
  endLine: number;
  content?: string;
}

export interface CitationValidationResult {
  validCitations: CodeCitation[];
  invalidCount: number;
}

export interface GroundedCodeAnswerResult {
  answer: string;
  citations: CodeCitation[];
  insufficientContext: boolean;
  missingContextReason: string | null;
  invalidCitationCount: number;
}

interface LineInterval {
  startLine: number;
  endLine: number;
}

interface SourceChunkIndex {
  mergedIntervalsBySource: Map<string, LineInterval[]>;
  chunksBySource: Map<string, RetrievedChunkReference[]>;
}

const MAX_FALLBACK_EXCERPT_CHARS = 240;

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function buildSourceKey(
  repository: string,
  branch: string,
  commitSha: string,
  filePath: string,
): string {
  return [repository, branch, commitSha, filePath].join('\0');
}

function buildSourceChunkIndex(
  retrievedChunks: readonly RetrievedChunkReference[],
): SourceChunkIndex {
  const groupedIntervals = new Map<string, LineInterval[]>();
  const chunksBySource = new Map<string, RetrievedChunkReference[]>();

  for (const chunk of retrievedChunks) {
    if (
      !Number.isInteger(chunk.startLine) ||
      !Number.isInteger(chunk.endLine) ||
      chunk.startLine < 1 ||
      chunk.endLine < chunk.startLine
    ) {
      continue;
    }

    const key = buildSourceKey(
      chunk.repositoryFullName,
      chunk.branch,
      chunk.commitSha,
      chunk.filePath,
    );
    const intervalList = groupedIntervals.get(key);
    if (intervalList) {
      intervalList.push({ startLine: chunk.startLine, endLine: chunk.endLine });
    } else {
      groupedIntervals.set(key, [{ startLine: chunk.startLine, endLine: chunk.endLine }]);
    }

    const chunkList = chunksBySource.get(key);
    if (chunkList) {
      chunkList.push(chunk);
    } else {
      chunksBySource.set(key, [chunk]);
    }
  }

  const mergedIntervalsBySource = new Map<string, LineInterval[]>();
  for (const [key, intervals] of groupedIntervals.entries()) {
    intervals.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
    const merged: LineInterval[] = [];
    for (const next of intervals) {
      const current = merged[merged.length - 1];
      if (current && next.startLine <= current.endLine + 1) {
        current.endLine = Math.max(current.endLine, next.endLine);
      } else {
        merged.push({ startLine: next.startLine, endLine: next.endLine });
      }
    }
    mergedIntervalsBySource.set(key, merged);
  }

  for (const chunkList of chunksBySource.values()) {
    chunkList.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  }

  return { mergedIntervalsBySource, chunksBySource };
}

function resolveGroundedExcerpt(
  citation: CodeCitation,
  sourceChunks: readonly RetrievedChunkReference[] | undefined,
): string | undefined {
  if (citation.excerpt === undefined) {
    return undefined;
  }

  const normalizedExcerpt = normalizeWhitespace(citation.excerpt);
  if (normalizedExcerpt.length === 0) {
    return redactSensitiveContent(citation.excerpt);
  }

  const overlappingWithContent = (sourceChunks ?? []).filter(
    (chunk): chunk is RetrievedChunkReference & { content: string } =>
      chunk.startLine <= citation.endLine &&
      chunk.endLine >= citation.startLine &&
      typeof chunk.content === 'string' &&
      chunk.content.trim().length > 0,
  );

  if (overlappingWithContent.length === 0) {
    return redactSensitiveContent(citation.excerpt);
  }

  const combinedContent = overlappingWithContent.map((chunk) => chunk.content).join('\n');
  const matchesChunkContent =
    overlappingWithContent.some((chunk) =>
      normalizeWhitespace(chunk.content).includes(normalizedExcerpt),
    ) || normalizeWhitespace(combinedContent).includes(normalizedExcerpt);

  if (matchesChunkContent) {
    return redactSensitiveContent(citation.excerpt);
  }

  const redactedCombinedNormalized = normalizeWhitespace(
    overlappingWithContent.map((chunk) => redactSensitiveContent(chunk.content)).join('\n'),
  );
  const fallbackSlice = redactSensitiveContent(
    redactedCombinedNormalized.slice(0, MAX_FALLBACK_EXCERPT_CHARS),
  ).trim();
  return fallbackSlice.length > 0 ? fallbackSlice : undefined;
}

/**
 * Verifies that every citation references an actually retrieved chunk at the exact
 * repository, branch, commit SHA, file path, and bounded integer line range.
 */
export function validateCitations(
  citations: readonly CodeCitation[],
  retrievedChunks: readonly RetrievedChunkReference[],
): CitationValidationResult {
  const validCitations: CodeCitation[] = [];
  const seenKeys = new Set<string>();
  const { mergedIntervalsBySource, chunksBySource } = buildSourceChunkIndex(retrievedChunks);
  let invalidCount = 0;

  for (const citation of citations) {
    const validLineRange =
      Number.isInteger(citation.startLine) &&
      Number.isInteger(citation.endLine) &&
      citation.startLine >= 1 &&
      citation.endLine >= citation.startLine;

    if (!validLineRange) {
      invalidCount += 1;
      continue;
    }

    const sourceKey = buildSourceKey(
      citation.repository,
      citation.branch,
      citation.commitSha,
      citation.filePath,
    );
    const intervals = mergedIntervalsBySource.get(sourceKey);
    const matchesChunk =
      intervals !== undefined &&
      intervals.some(
        (interval) =>
          citation.startLine >= interval.startLine && citation.endLine <= interval.endLine,
      );

    if (!matchesChunk) {
      invalidCount += 1;
      continue;
    }

    const dedupeKey = [
      citation.repository,
      citation.branch,
      citation.commitSha,
      citation.filePath,
      citation.startLine,
      citation.endLine,
    ].join('\0');

    if (!seenKeys.has(dedupeKey)) {
      seenKeys.add(dedupeKey);
      const safeExcerpt = resolveGroundedExcerpt(citation, chunksBySource.get(sourceKey));
      validCitations.push({
        repository: citation.repository,
        branch: citation.branch,
        commitSha: citation.commitSha,
        filePath: citation.filePath,
        startLine: citation.startLine,
        endLine: citation.endLine,
        ...(safeExcerpt !== undefined ? { excerpt: safeExcerpt } : {}),
      });
    }
  }

  return {
    validCitations,
    invalidCount,
  };
}

/**
 * Enforces grounded Code Intelligence invariants: strips invalid citations and forces
 * `insufficientContext = true` if a non-insufficient answer lacks any valid citation.
 */
export function enforceGroundedCodeAnswer(
  payload: AiCodeAnswerPayload,
  retrievedChunks: readonly RetrievedChunkReference[],
): GroundedCodeAnswerResult {
  const { validCitations, invalidCount } = validateCitations(payload.citations, retrievedChunks);

  if (!payload.insufficientContext && validCitations.length === 0) {
    const warning =
      payload.missingContextReason ??
      'No cited file ranges matched the retrieved repository context; response downgraded to insufficient context to avoid ungrounded claims.';

    return {
      answer: `${payload.answer}\n\n[Grounding notice: ${warning}]`,
      citations: [],
      insufficientContext: true,
      missingContextReason: warning,
      invalidCitationCount: invalidCount,
    };
  }

  return {
    answer: payload.answer,
    citations: validCitations,
    insufficientContext: payload.insufficientContext,
    missingContextReason: payload.missingContextReason ?? null,
    invalidCitationCount: invalidCount,
  };
}
