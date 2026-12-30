/**
 * Binary 200 ms audio chunk format per docs/CONTRACT.md:
 *   bytes 0..7   : float64 LE = server-clock ms of the FIRST sample
 *   bytes 8..11  : uint32 LE  = sequence number
 *   bytes 12..   : 1600 int16 LE samples at 8000 Hz (3200 bytes)
 * Total: 3212 bytes per chunk.
 */

export const CHUNK_SAMPLE_RATE = 8000;
export const CHUNK_SAMPLES = 1600;
export const CHUNK_DURATION_MS = (CHUNK_SAMPLES / CHUNK_SAMPLE_RATE) * 1000; // 200 ms
export const CHUNK_HEADER_BYTES = 12;
export const CHUNK_TOTAL_BYTES = CHUNK_HEADER_BYTES + CHUNK_SAMPLES * 2; // 3212

export interface DecodedChunk {
  timestampMs: number;
  seq: number;
  samples: Int16Array;
}

export function floatToInt16(sample: number): number {
  if (!Number.isFinite(sample)) return 0;
  const clamped = Math.max(-1, Math.min(1, sample));
  const scaled = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  return Math.max(-32768, Math.min(32767, scaled));
}

export function encodeChunk(
  timestampMs: number,
  seq: number,
  samples: Float32Array | Int16Array,
): ArrayBuffer {
  if (samples.length !== CHUNK_SAMPLES) {
    throw new RangeError(
      `Chunk must have exactly ${CHUNK_SAMPLES} samples, got ${samples.length}`,
    );
  }
  if (!Number.isFinite(timestampMs)) {
    throw new RangeError(`Invalid chunk timestampMs: ${timestampMs}`);
  }
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xffffffff) {
    throw new RangeError(`Invalid chunk seq: ${seq}`);
  }

  const buffer = new ArrayBuffer(CHUNK_TOTAL_BYTES);
  const view = new DataView(buffer);
  view.setFloat64(0, timestampMs, true);
  view.setUint32(8, seq >>> 0, true);

  if (samples instanceof Int16Array) {
    for (let i = 0; i < CHUNK_SAMPLES; i++) {
      view.setInt16(CHUNK_HEADER_BYTES + i * 2, samples[i]!, true);
    }
  } else {
    for (let i = 0; i < CHUNK_SAMPLES; i++) {
      view.setInt16(
        CHUNK_HEADER_BYTES + i * 2,
        floatToInt16(samples[i]!),
        true,
      );
    }
  }

  return buffer;
}

export function decodeChunk(buffer: ArrayBuffer): DecodedChunk {
  if (buffer.byteLength !== CHUNK_TOTAL_BYTES) {
    throw new RangeError(
      `Chunk buffer must be ${CHUNK_TOTAL_BYTES} bytes, got ${buffer.byteLength}`,
    );
  }

  const view = new DataView(buffer);
  const timestampMs = view.getFloat64(0, true);
  const seq = view.getUint32(8, true);
  const samples = new Int16Array(CHUNK_SAMPLES);

  for (let i = 0; i < CHUNK_SAMPLES; i++) {
    samples[i] = view.getInt16(CHUNK_HEADER_BYTES + i * 2, true);
  }

  return { timestampMs, seq, samples };
}

export interface EmittedChunk {
  seq: number;
  timestampMs: number;
  buffer: ArrayBuffer;
}

/**
 * Accumulates arbitrary-length 8 kHz mono Float32 blocks and emits exact
 * 200 ms (1600-sample) encoded binary chunks.
 *
 * Timestamps advance strictly by emitted sample count from the anchored
 * startServerMs — never from message arrival times.
 */
export class ChunkAssembler {
  private readonly pending = new Float32Array(CHUNK_SAMPLES);
  private filled = 0;
  private seq = 0;
  private startServerMs: number | null = null;
  private emittedSamples = 0;

  setStartServerMs(ms: number): void {
    if (this.startServerMs === null && Number.isFinite(ms)) {
      this.startServerMs = ms;
    }
  }

  get hasAnchor(): boolean {
    return this.startServerMs !== null;
  }

  get nextSeq(): number {
    return this.seq;
  }

  /** Server time of the next sample that will be pushed, or null before anchoring. */
  get nextSampleServerMs(): number | null {
    if (this.startServerMs === null) return null;
    return (
      this.startServerMs +
      ((this.emittedSamples + this.filled) / CHUNK_SAMPLE_RATE) * 1000
    );
  }

  /**
   * Forget the time anchor but keep counting seq. Needed when the audio clock
   * paused (locked phone): sample counting alone would then place all later
   * audio too early.
   */
  dropAnchor(): void {
    this.filled = 0;
    this.startServerMs = null;
    this.emittedSamples = 0;
  }

  reset(): void {
    this.filled = 0;
    this.seq = 0;
    this.startServerMs = null;
    this.emittedSamples = 0;
  }

  push(samples: Float32Array): EmittedChunk[] {
    if (samples.length === 0) return [];
    if (this.startServerMs === null) {
      throw new Error('ChunkAssembler requires startServerMs before pushing samples');
    }

    const out: EmittedChunk[] = [];
    let readOffset = 0;

    while (readOffset < samples.length) {
      const toCopy = Math.min(
        CHUNK_SAMPLES - this.filled,
        samples.length - readOffset,
      );
      this.pending.set(
        samples.subarray(readOffset, readOffset + toCopy),
        this.filled,
      );
      this.filled += toCopy;
      readOffset += toCopy;

      if (this.filled === CHUNK_SAMPLES) {
        const timestampMs =
          this.startServerMs + (this.emittedSamples / CHUNK_SAMPLE_RATE) * 1000;
        const seq = this.seq;
        const buffer = encodeChunk(timestampMs, seq, this.pending);
        out.push({ seq, timestampMs, buffer });

        this.seq = (this.seq + 1) >>> 0;
        this.emittedSamples += CHUNK_SAMPLES;
        this.filled = 0;
      }
    }

    return out;
  }
}
