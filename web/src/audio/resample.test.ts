import { describe, expect, it } from 'vitest';
import { StreamingResampler, TARGET_SAMPLE_RATE } from './resample';

function generateSine(
  freqHz: number,
  sampleRate: number,
  numSamples: number,
  amplitude = 0.8,
): Float32Array {
  const out = new Float32Array(numSamples);
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  for (let i = 0; i < numSamples; i++) {
    out[i] = amplitude * Math.sin(omega * i);
  }
  return out;
}

function rms(samples: Float32Array, start: number, end: number): number {
  let sumSq = 0;
  const count = end - start;
  for (let i = start; i < end; i++) {
    const v = samples[i]!;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / count);
}

function concatBlocks(blocks: Float32Array[]): Float32Array {
  let total = 0;
  for (const b of blocks) total += b.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const b of blocks) {
    out.set(b, offset);
    offset += b.length;
  }
  return out;
}

describe('StreamingResampler', () => {
  it.each([44100, 48000])(
    'passes a 1 kHz tone within 0.2 dB at %i Hz',
    (inputRate) => {
      const resampler = new StreamingResampler({ inputRate });
      const durationS = 2;
      const input = generateSine(1000, inputRate, inputRate * durationS, 0.75);
      const output = resampler.process(input);

      // Trim startup/tail transient margins (0.1 s each side)
      const margin = Math.floor(TARGET_SAMPLE_RATE * 0.1);
      const inRms = rms(input, Math.floor(inputRate * 0.1), input.length - Math.floor(inputRate * 0.1));
      const outRms = rms(output, margin, output.length - margin);

      const gainDb = 20 * Math.log10(outRms / inRms);
      expect(Math.abs(gainDb)).toBeLessThan(0.2);
    },
  );

  it.each([44100, 48000])(
    'rejects a 6 kHz tone by > 50 dB at %i Hz',
    (inputRate) => {
      const resampler = new StreamingResampler({ inputRate });
      const durationS = 2;
      const input = generateSine(6000, inputRate, inputRate * durationS, 0.9);
      const output = resampler.process(input);

      const margin = Math.floor(TARGET_SAMPLE_RATE * 0.1);
      const inRms = rms(input, Math.floor(inputRate * 0.1), input.length - Math.floor(inputRate * 0.1));
      const outRms = rms(output, margin, output.length - margin);

      const rejectionDb = -20 * Math.log10(Math.max(outRms, 1e-12) / inRms);
      expect(rejectionDb).toBeGreaterThan(50);
    },
  );

  it.each([44100, 48000])(
    'produces exact output sample count over 60 s at %i Hz',
    (inputRate) => {
      const resampler = new StreamingResampler({ inputRate });
      const totalInput = inputRate * 60;
      const blockSize = 512;
      const block = new Float32Array(blockSize);

      let totalOut = 0;
      let remaining = totalInput;
      while (remaining > 0) {
        const n = Math.min(blockSize, remaining);
        const slice = n === blockSize ? block : block.subarray(0, n);
        const out = resampler.process(slice);
        totalOut += out.length;
        remaining -= n;
      }

      expect(totalOut).toBe(TARGET_SAMPLE_RATE * 60); // exactly 480,000
    },
  );

  it.each([44100, 48000])(
    'produces identical output independent of block sizes at %i Hz',
    (inputRate) => {
      const numSamples = inputRate; // 1 second
      const input = new Float32Array(numSamples);
      for (let i = 0; i < numSamples; i++) {
        // Composite signal across passband
        input[i] =
          0.5 * Math.sin((2 * Math.PI * 440 * i) / inputRate) +
          0.3 * Math.sin((2 * Math.PI * 1234 * i) / inputRate) +
          0.2 * Math.cos((2 * Math.PI * 2400 * i) / inputRate);
      }

      // Single giant block
      const refResampler = new StreamingResampler({ inputRate });
      const ref = refResampler.process(input);

      // Fixed 128-sample blocks (AudioWorklet quantum size)
      const r128 = new StreamingResampler({ inputRate });
      const blocks128: Float32Array[] = [];
      for (let i = 0; i < input.length; i += 128) {
        blocks128.push(r128.process(input.subarray(i, Math.min(i + 128, input.length))));
      }
      const out128 = concatBlocks(blocks128);

      // Prime / irregular varying block sizes
      const rVar = new StreamingResampler({ inputRate });
      const sizes = [1, 7, 13, 64, 137, 251, 509, 1021, 31, 5];
      const blocksVar: Float32Array[] = [];
      let pos = 0;
      let si = 0;
      while (pos < input.length) {
        const len = Math.min(sizes[si % sizes.length]!, input.length - pos);
        blocksVar.push(rVar.process(input.subarray(pos, pos + len)));
        pos += len;
        si += 1;
      }
      const outVar = concatBlocks(blocksVar);

      expect(out128.length).toBe(ref.length);
      expect(outVar.length).toBe(ref.length);

      let maxDiff128 = 0;
      let maxDiffVar = 0;
      for (let i = 0; i < ref.length; i++) {
        maxDiff128 = Math.max(maxDiff128, Math.abs(out128[i]! - ref[i]!));
        maxDiffVar = Math.max(maxDiffVar, Math.abs(outVar[i]! - ref[i]!));
      }
      expect(maxDiff128).toBeLessThan(1e-6);
      expect(maxDiffVar).toBeLessThan(1e-6);
    },
  );

  it('passes through cleanly when inputRate already equals 8000 Hz', () => {
    const resampler = new StreamingResampler({ inputRate: 8000 });
    const input = generateSine(1000, 8000, 1600, 0.5);
    const out = resampler.process(input);
    expect(out.length).toBe(1600);
    for (let i = 0; i < 1600; i++) {
      expect(out[i]).toBeCloseTo(input[i]!, 6);
    }
  });
});
