import { describe, expect, it } from 'vitest';
import {
  CHUNK_DURATION_MS,
  CHUNK_HEADER_BYTES,
  CHUNK_SAMPLES,
  CHUNK_TOTAL_BYTES,
  ChunkAssembler,
  decodeChunk,
  encodeChunk,
  floatToInt16,
} from './chunk';

describe('chunk format', () => {
  it('encodes exact 3212-byte little-endian layout per contract', () => {
    const samples = new Float32Array(CHUNK_SAMPLES);
    samples[0] = 0;
    samples[1] = 1.0;
    samples[2] = -1.0;
    samples[3] = 0.5;
    samples[1599] = -0.25;

    const ts = 1735689600123.456;
    const seq = 42;
    const buf = encodeChunk(ts, seq, samples);

    expect(buf.byteLength).toBe(CHUNK_TOTAL_BYTES);
    expect(buf.byteLength).toBe(12 + 1600 * 2);

    const view = new DataView(buf);
    expect(view.getFloat64(0, true)).toBe(ts);
    expect(view.getUint32(8, true)).toBe(seq);
    expect(view.getInt16(CHUNK_HEADER_BYTES + 0, true)).toBe(0);
    expect(view.getInt16(CHUNK_HEADER_BYTES + 2, true)).toBe(32767);
    expect(view.getInt16(CHUNK_HEADER_BYTES + 4, true)).toBe(-32768);
    expect(view.getInt16(CHUNK_HEADER_BYTES + 6, true)).toBe(16384);
    expect(view.getInt16(CHUNK_HEADER_BYTES + 1599 * 2, true)).toBe(-8192);
  });

  it('clamps out-of-range and non-finite floats safely', () => {
    expect(floatToInt16(1.5)).toBe(32767);
    expect(floatToInt16(-1.5)).toBe(-32768);
    expect(floatToInt16(Number.NaN)).toBe(0);
    expect(floatToInt16(Number.POSITIVE_INFINITY)).toBe(0);
    expect(floatToInt16(0)).toBe(0);
  });

  it('round-trips through decodeChunk', () => {
    const src = new Int16Array(CHUNK_SAMPLES);
    for (let i = 0; i < CHUNK_SAMPLES; i++) {
      src[i] = ((i * 37) % 65536) - 32768;
    }
    const ts = 1700000000500.25;
    const seq = 123456;
    const buf = encodeChunk(ts, seq, src);
    const decoded = decodeChunk(buf);

    expect(decoded.timestampMs).toBe(ts);
    expect(decoded.seq).toBe(seq);
    expect(decoded.samples).toEqual(src);
  });

  it('rejects wrong sample count', () => {
    expect(() => encodeChunk(1000, 0, new Float32Array(800))).toThrow();
  });

  it('ChunkAssembler advances timestamp strictly by sample count (200 ms) and seq by 1', () => {
    const assembler = new ChunkAssembler();
    const startMs = 1735689600000.5;
    assembler.setStartServerMs(startMs);

    // Feed 3.5 chunks (5600 samples) in irregular pieces
    const pieceSizes = [300, 500, 900, 1500, 100, 2300];
    const emitted = [];
    for (const sz of pieceSizes) {
      emitted.push(...assembler.push(new Float32Array(sz)));
    }

    expect(emitted.length).toBe(3);
    for (let i = 0; i < 3; i++) {
      const c = emitted[i]!;
      expect(c.seq).toBe(i);
      expect(c.timestampMs).toBeCloseTo(startMs + i * CHUNK_DURATION_MS, 6);
      const decoded = decodeChunk(c.buffer);
      expect(decoded.seq).toBe(i);
      expect(decoded.timestampMs).toBeCloseTo(startMs + i * 200, 6);
    }
  });

  it('re-anchors after a pause without reusing sequence numbers', () => {
    const a = new ChunkAssembler();
    a.setStartServerMs(1000);
    a.push(new Float32Array(1600));
    a.push(new Float32Array(800));
    expect(a.nextSampleServerMs).toBe(1300);
    a.dropAnchor();
    expect(a.hasAnchor).toBe(false);
    a.setStartServerMs(9000);
    const [c] = a.push(new Float32Array(1600));
    expect(c?.seq).toBe(1);
    expect(c?.timestampMs).toBe(9000);
  });
});
