/**
 * Float32 vector serialization and application-side cosine similarity helpers
 * for SQLite BLOB-backed `CodeChunk.embedding` storage.
 */

export function encodeFloat32Vector(vector: readonly number[]): Buffer {
  if (vector.length === 0) {
    throw new Error('Embedding vector must not be empty');
  }

  const buffer = Buffer.allocUnsafe(vector.length * 4);
  for (let i = 0; i < vector.length; i += 1) {
    const value = vector[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Embedding vector contains non-finite value at index ${i}`);
    }
    buffer.writeFloatLE(value, i * 4);
  }
  return buffer;
}

export function decodeFloat32Vector(
  bytes: Uint8Array,
  expectedDimension: number,
): Float32Array | null {
  if (!Number.isInteger(expectedDimension) || expectedDimension <= 0) {
    return null;
  }

  const expectedBytes = expectedDimension * 4;
  if (bytes.byteLength !== expectedBytes) {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const result = new Float32Array(expectedDimension);
  for (let i = 0; i < expectedDimension; i += 1) {
    const value = view.getFloat32(i * 4, true);
    if (!Number.isFinite(value)) {
      return null;
    }
    result[i] = value;
  }

  return result;
}

export function computeCosineSimilarity(
  queryVector: readonly number[],
  candidateBytes: Uint8Array,
  expectedDimension: number,
): number | null {
  if (
    !Number.isInteger(expectedDimension) ||
    expectedDimension <= 0 ||
    queryVector.length !== expectedDimension
  ) {
    return null;
  }

  const candidate = decodeFloat32Vector(candidateBytes, expectedDimension);
  if (!candidate) {
    return null;
  }

  let dot = 0;
  let queryNormSq = 0;
  let candidateNormSq = 0;

  for (let i = 0; i < expectedDimension; i += 1) {
    const q = queryVector[i];
    if (typeof q !== 'number' || !Number.isFinite(q)) {
      return null;
    }
    const c = candidate[i]!;
    dot += q * c;
    queryNormSq += q * q;
    candidateNormSq += c * c;
  }

  if (queryNormSq <= 0 || candidateNormSq <= 0 || !Number.isFinite(dot)) {
    return null;
  }

  const denominator = Math.sqrt(queryNormSq) * Math.sqrt(candidateNormSq);
  if (denominator <= 0 || !Number.isFinite(denominator)) {
    return null;
  }

  const rawSimilarity = dot / denominator;
  if (!Number.isFinite(rawSimilarity)) {
    return null;
  }

  return Math.max(-1, Math.min(1, rawSimilarity));
}
