import { redactSensitiveContent } from './redaction';

export type DiagnosticStackLanguage = 'javascript' | 'python' | 'generic';

export interface DiagnosticContextInput {
  title?: string | null;
  description?: string | null;
  stackTrace?: string | null;
  logs?: string | null;
  testFailureOutput?: string | null;
}

export interface ParsedStackFrame {
  filePath: string;
  lineNumber: number;
  columnNumber?: number;
  functionName?: string;
  language: DiagnosticStackLanguage;
  raw: string;
}

export interface ParsedErrorInfo {
  errorClass?: string;
  message: string;
}

export interface ParsedDiagnosticContext {
  frames: ParsedStackFrame[];
  errors: ParsedErrorInfo[];
  filePaths: string[];
  lineNumbers: number[];
  symbols: string[];
  searchTerms: string[];
}

const KNOWN_CODE_EXT_PATTERN =
  /\.(?:[cm]?[jt]sx?|py|go|java|kt|kts|rb|php|cs|cpp|cc|c|h|hpp|swift|scala|sql|sh|bash|zsh|yaml|yml|json|toml|prisma|md)$/i;

const JS_PAREN_FRAME_PATTERN =
  /^\s*at\s+(?:async\s+)?(?:new\s+)?(.+?)\s+\((.+?):(\d+)(?::(\d+))?\)\s*$/;
const JS_BARE_FRAME_PATTERN = /^\s*at\s+(?:async\s+)?(.+?):(\d+)(?::(\d+))?\s*$/;
const JS_AT_SIGN_FRAME_PATTERN = /^\s*([^@\s]+)@(.+?):(\d+)(?::(\d+))?\s*$/;

const PYTHON_FRAME_PATTERN = /^\s*File\s+"([^"]+)",\s+line\s+(\d+)(?:,\s+in\s+([^\s]+))?/;

const TS_COMPILER_DIAG_PATTERN =
  /(?:^|\s)([^\s():]+\.[A-Za-z0-9]+)\((\d+),(\d+)\):\s*(?:error|warning)\s+[A-Z]+\d+:/;

const GENERIC_FILE_LINE_PATTERN =
  /(?:^|[\s(>["'])([A-Za-z0-9_./\\:-]+\.[A-Za-z0-9]+):(\d+)(?::(\d+))?(?=$|[\s)<\]"',:;])/g;

const ERROR_CLASS_LINE_PATTERN =
  /^\s*(?:[A-Za-z0-9_.]*(?:Error|Exception|Panic|Failure|Fault))\b\s*:\s*(.+)$/;
const ERROR_CLASS_CAPTURE_PATTERN =
  /^\s*([A-Za-z0-9_.]*(?:Error|Exception|Panic|Failure|Fault))\b\s*:\s*(.+)$/;
const LOG_ERROR_LINE_PATTERN =
  /^\s*(?:\[(?:ERROR|FATAL|CRITICAL)\]|(?:ERROR|FATAL|CRITICAL):)\s+(.+)$/i;

function normalizeExtractedFilePath(rawPath: string): string | null {
  let candidate = rawPath.trim().replace(/^["']+|["']+$/g, '');
  if (!candidate) {
    return null;
  }

  if (
    /^https?:\/\//i.test(candidate) ||
    candidate.startsWith('node:') ||
    candidate.startsWith('<') ||
    candidate === 'native' ||
    candidate === 'eval'
  ) {
    return null;
  }

  if (candidate.startsWith('webpack-internal:///')) {
    candidate = candidate.slice('webpack-internal:///'.length);
  } else if (candidate.startsWith('file://')) {
    candidate = candidate.slice('file://'.length);
  }

  const queryIdx = candidate.search(/[?#]/);
  if (queryIdx !== -1) {
    candidate = candidate.slice(0, queryIdx);
  }

  candidate = candidate.replace(/\\/g, '/');

  if (/^\/[A-Za-z]:\//.test(candidate)) {
    candidate = candidate.slice(1);
  }
  if (/^[A-Za-z]:\//.test(candidate)) {
    candidate = candidate.slice(3);
  }

  candidate = candidate.replace(/^\/+/, '');
  candidate = candidate.replace(/\/+/g, '/');

  if (!candidate || candidate.startsWith('internal/')) {
    return null;
  }

  const segments = candidate.split('/');
  const resolved: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') {
      continue;
    }
    if (seg === '..') {
      if (resolved.length === 0) {
        return null;
      }
      resolved.pop();
      continue;
    }
    resolved.push(seg);
  }

  if (resolved.length === 0) {
    return null;
  }

  const normalized = resolved.join('/');
  if (!KNOWN_CODE_EXT_PATTERN.test(normalized) && !normalized.includes('/')) {
    return null;
  }

  return normalized;
}

function cleanFunctionSymbol(rawFn: string | undefined): string | undefined {
  if (!rawFn) {
    return undefined;
  }
  let cleaned = rawFn.trim();
  if (!cleaned || cleaned === '<anonymous>' || cleaned === '<module>') {
    return undefined;
  }
  if (cleaned.endsWith('.<anonymous>')) {
    cleaned = cleaned.slice(0, -'.<anonymous>'.length);
  }
  cleaned = redactSensitiveContent(cleaned);
  return cleaned || undefined;
}

function addSymbolTokens(symbolSet: Set<string>, fnName: string | undefined): void {
  if (!fnName) {
    return;
  }
  const withoutClosure = fnName.replace(/::\{\{closure\}\}/g, '');
  if (withoutClosure) {
    symbolSet.add(withoutClosure);
  }
  for (const part of withoutClosure.split(/\.|::/)) {
    const trimmed = part.trim();
    if (
      trimmed &&
      trimmed !== '<anonymous>' &&
      trimmed !== '{{closure}}' &&
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)
    ) {
      symbolSet.add(trimmed);
    }
  }
}

function pushFrame(
  frames: ParsedStackFrame[],
  seenFrameKeys: Set<string>,
  frame: ParsedStackFrame,
): void {
  const key = `${frame.filePath}:${frame.lineNumber}:${frame.columnNumber ?? ''}:${frame.functionName ?? ''}`;
  if (seenFrameKeys.has(key)) {
    return;
  }
  seenFrameKeys.add(key);
  frames.push(frame);
}

/**
 * Extracts normalized relative file paths, line numbers, error classes/messages, and symbols
 * from JS/TS, Python, and generic stack traces, logs, and test failure outputs.
 */
export function parseDiagnosticContext(
  input: string | DiagnosticContextInput,
): ParsedDiagnosticContext {
  const sections: string[] = [];
  if (typeof input === 'string') {
    if (input.trim()) {
      sections.push(input);
    }
  } else {
    for (const part of [
      input.stackTrace,
      input.testFailureOutput,
      input.logs,
      input.description,
      input.title,
    ]) {
      if (typeof part === 'string' && part.trim()) {
        sections.push(part);
      }
    }
  }

  const frames: ParsedStackFrame[] = [];
  const seenFrameKeys = new Set<string>();
  const errors: ParsedErrorInfo[] = [];
  const seenErrors = new Set<string>();
  const filePathSet = new Set<string>();
  const lineNumberSet = new Set<number>();
  const symbolSet = new Set<string>();

  const addError = (errorClass: string | undefined, rawMessage: string) => {
    const message = redactSensitiveContent(rawMessage.trim());
    if (!message) {
      return;
    }
    const cleanClass = errorClass?.trim() || undefined;
    const key = `${cleanClass ?? ''}\0${message}`;
    if (!seenErrors.has(key)) {
      seenErrors.add(key);
      errors.push({
        ...(cleanClass ? { errorClass: cleanClass } : {}),
        message,
      });
    }
  };

  for (const section of sections) {
    const lines = section.split(/\r?\n/);

    for (const rawLine of lines) {
      const redactedLine = redactSensitiveContent(rawLine);
      const trimmed = redactedLine.trim();

      if (!trimmed) {
        continue;
      }

      const pyMatch = PYTHON_FRAME_PATTERN.exec(redactedLine);
      if (pyMatch?.[1] && pyMatch[2]) {
        const filePath = normalizeExtractedFilePath(pyMatch[1]);
        const lineNumber = Number.parseInt(pyMatch[2], 10);
        const functionName = cleanFunctionSymbol(pyMatch[3]);
        if (filePath && Number.isInteger(lineNumber) && lineNumber > 0) {
          filePathSet.add(filePath);
          lineNumberSet.add(lineNumber);
          addSymbolTokens(symbolSet, functionName);
          pushFrame(frames, seenFrameKeys, {
            filePath,
            lineNumber,
            ...(functionName ? { functionName } : {}),
            language: 'python',
            raw: trimmed,
          });
        }
        continue;
      }

      const jsParenMatch = JS_PAREN_FRAME_PATTERN.exec(redactedLine);
      if (jsParenMatch?.[2] && jsParenMatch[3]) {
        const filePath = normalizeExtractedFilePath(jsParenMatch[2]);
        const lineNumber = Number.parseInt(jsParenMatch[3], 10);
        const columnNumber = jsParenMatch[4] ? Number.parseInt(jsParenMatch[4], 10) : undefined;
        const functionName = cleanFunctionSymbol(jsParenMatch[1]);
        if (filePath && Number.isInteger(lineNumber) && lineNumber > 0) {
          filePathSet.add(filePath);
          lineNumberSet.add(lineNumber);
          addSymbolTokens(symbolSet, functionName);
          pushFrame(frames, seenFrameKeys, {
            filePath,
            lineNumber,
            ...(columnNumber !== undefined && Number.isInteger(columnNumber)
              ? { columnNumber }
              : {}),
            ...(functionName ? { functionName } : {}),
            language: 'javascript',
            raw: trimmed,
          });
        }
        continue;
      }

      const bareAtMatch = JS_BARE_FRAME_PATTERN.exec(redactedLine);
      if (bareAtMatch?.[1] && bareAtMatch[2]) {
        const filePath = normalizeExtractedFilePath(bareAtMatch[1]);
        const lineNumber = Number.parseInt(bareAtMatch[2], 10);
        const columnNumber = bareAtMatch[3] ? Number.parseInt(bareAtMatch[3], 10) : undefined;
        if (filePath && Number.isInteger(lineNumber) && lineNumber > 0) {
          filePathSet.add(filePath);
          lineNumberSet.add(lineNumber);
          pushFrame(frames, seenFrameKeys, {
            filePath,
            lineNumber,
            ...(columnNumber !== undefined && Number.isInteger(columnNumber)
              ? { columnNumber }
              : {}),
            language: 'javascript',
            raw: trimmed,
          });
        }
        continue;
      }

      const atSignMatch = JS_AT_SIGN_FRAME_PATTERN.exec(redactedLine);
      if (atSignMatch?.[1] && atSignMatch[2] && atSignMatch[3]) {
        const filePath = normalizeExtractedFilePath(atSignMatch[2]);
        const lineNumber = Number.parseInt(atSignMatch[3], 10);
        const columnNumber = atSignMatch[4] ? Number.parseInt(atSignMatch[4], 10) : undefined;
        const functionName = cleanFunctionSymbol(atSignMatch[1]);
        if (filePath && Number.isInteger(lineNumber) && lineNumber > 0) {
          filePathSet.add(filePath);
          lineNumberSet.add(lineNumber);
          addSymbolTokens(symbolSet, functionName);
          pushFrame(frames, seenFrameKeys, {
            filePath,
            lineNumber,
            ...(columnNumber !== undefined && Number.isInteger(columnNumber)
              ? { columnNumber }
              : {}),
            ...(functionName ? { functionName } : {}),
            language: 'javascript',
            raw: trimmed,
          });
          continue;
        }
      }

      const tsDiagMatch = TS_COMPILER_DIAG_PATTERN.exec(redactedLine);
      if (tsDiagMatch?.[1] && tsDiagMatch[2] && tsDiagMatch[3]) {
        const filePath = normalizeExtractedFilePath(tsDiagMatch[1]);
        const lineNumber = Number.parseInt(tsDiagMatch[2], 10);
        const columnNumber = Number.parseInt(tsDiagMatch[3], 10);
        if (filePath && Number.isInteger(lineNumber) && lineNumber > 0) {
          filePathSet.add(filePath);
          lineNumberSet.add(lineNumber);
          pushFrame(frames, seenFrameKeys, {
            filePath,
            lineNumber,
            ...(Number.isInteger(columnNumber) ? { columnNumber } : {}),
            language: 'generic',
            raw: trimmed,
          });
        }
      }

      GENERIC_FILE_LINE_PATTERN.lastIndex = 0;
      let genericMatch: RegExpExecArray | null;
      while ((genericMatch = GENERIC_FILE_LINE_PATTERN.exec(redactedLine)) !== null) {
        if (!genericMatch[1] || !genericMatch[2]) {
          continue;
        }
        const filePath = normalizeExtractedFilePath(genericMatch[1]);
        const lineNumber = Number.parseInt(genericMatch[2], 10);
        const columnNumber = genericMatch[3] ? Number.parseInt(genericMatch[3], 10) : undefined;
        if (
          filePath &&
          KNOWN_CODE_EXT_PATTERN.test(filePath) &&
          Number.isInteger(lineNumber) &&
          lineNumber > 0
        ) {
          filePathSet.add(filePath);
          lineNumberSet.add(lineNumber);
          pushFrame(frames, seenFrameKeys, {
            filePath,
            lineNumber,
            ...(columnNumber !== undefined && Number.isInteger(columnNumber)
              ? { columnNumber }
              : {}),
            language: 'generic',
            raw: trimmed,
          });
        }
      }

      if (ERROR_CLASS_LINE_PATTERN.test(redactedLine)) {
        const errMatch = ERROR_CLASS_CAPTURE_PATTERN.exec(redactedLine);
        if (errMatch?.[1] && errMatch[2]) {
          addError(errMatch[1], errMatch[2]);
        }
      } else {
        const logErrMatch = LOG_ERROR_LINE_PATTERN.exec(redactedLine);
        if (logErrMatch?.[1]) {
          addError(undefined, logErrMatch[1]);
        }
      }
    }
  }

  const filePaths = Array.from(filePathSet);
  const lineNumbers = Array.from(lineNumberSet);
  const symbols = Array.from(symbolSet);

  const searchTermSet = new Set<string>();
  for (const filePath of filePaths) {
    searchTermSet.add(filePath);
    const basename = filePath.split('/').pop();
    if (basename) {
      searchTermSet.add(basename);
    }
  }
  for (const symbol of symbols) {
    searchTermSet.add(symbol);
  }
  for (const error of errors) {
    if (error.errorClass) {
      searchTermSet.add(error.errorClass);
    }
  }

  return {
    frames,
    errors,
    filePaths,
    lineNumbers,
    symbols,
    searchTerms: Array.from(searchTermSet),
  };
}
