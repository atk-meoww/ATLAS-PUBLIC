import { describe, expect, it } from 'vitest';
import { computeCosineSimilarity, decodeFloat32Vector, encodeFloat32Vector } from './vector';

describe('@atlas/database vector codec and cosine similarity', () => {
  it('encodes and decodes IEEE-754 little-endian Float32 vectors', () => {
    const encoded = encodeFloat32Vector([1, -0.5, 0.25, 0]);
    expect(Buffer.isBuffer(encoded)).toBe(true);
    expect(encoded.byteLength).toBe(16);

    const decoded = decodeFloat32Vector(encoded, 4);
    expect(decoded).not.toBeNull();
    expect(decoded).toHaveLength(4);
    expect(decoded?.[0]).toBeCloseTo(1, 6);
    expect(decoded?.[1]).toBeCloseTo(-0.5, 6);
    expect(decoded?.[2]).toBeCloseTo(0.25, 6);
    expect(decoded?.[3]).toBeCloseTo(0, 6);
  });

  it('rejects empty or non-finite vectors during encoding', () => {
    expect(() => encodeFloat32Vector([])).toThrow(/must not be empty/);
    expect(() => encodeFloat32Vector([1, Number.NaN])).toThrow(/non-finite/);
    expect(() => encodeFloat32Vector([1, Number.POSITIVE_INFINITY])).toThrow(/non-finite/);
  });

  it('returns null when decoding mismatched byte length, invalid dimension, or NaN bytes', () => {
    const encoded = encodeFloat32Vector([1, 2, 3]);
    expect(decodeFloat32Vector(encoded, 4)).toBeNull();
    expect(decodeFloat32Vector(encoded, 0)).toBeNull();
    expect(decodeFloat32Vector(encoded, -1)).toBeNull();

    const nanBuf = Buffer.alloc(8);
    nanBuf.writeFloatLE(1, 0);
    nanBuf.writeFloatLE(Number.NaN, 4);
    expect(decodeFloat32Vector(nanBuf, 2)).toBeNull();
  });

  it('computes accurate cosine similarity and rejects invalid inputs', () => {
    const identical = encodeFloat32Vector([3, 4, 0]);
    const orthogonal = encodeFloat32Vector([0, 0, 5]);
    const opposite = encodeFloat32Vector([-3, -4, 0]);
    const zeroVec = encodeFloat32Vector([0, 0, 0]);

    expect(computeCosineSimilarity([6, 8, 0], identical, 3)).toBeCloseTo(1, 6);
    expect(computeCosineSimilarity([3, 4, 0], orthogonal, 3)).toBeCloseTo(0, 6);
    expect(computeCosineSimilarity([3, 4, 0], opposite, 3)).toBeCloseTo(-1, 6);

    expect(computeCosineSimilarity([1, 0, 0], zeroVec, 3)).toBeNull();
    expect(computeCosineSimilarity([0, 0, 0], identical, 3)).toBeNull();
    expect(computeCosineSimilarity([1, 0], identical, 3)).toBeNull();
    expect(computeCosineSimilarity([1, Number.NaN, 0], identical, 3)).toBeNull();
  });
});
