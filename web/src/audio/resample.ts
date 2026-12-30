/**
 * Streaming windowed-sinc audio resampler to 8000 Hz (or any target rate).
 *
 * Uses a 4-term Blackman-Harris windowed sinc low-pass filter (~3600 Hz cutoff
 * for 8 kHz output) with exact integer rational phase tracking so there is zero
 * phase drift, exact sample counts over long durations, and bit-identical output
 * regardless of input block size.
 */

export const TARGET_SAMPLE_RATE = 8000;
export const DEFAULT_CUTOFF_HZ = 3600;

const ZERO_CROSSINGS = 14;
const MAX_EXACT_POLYPHASE_PHASES = 512;
const INTERP_TABLE_PHASES = 512;

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function sinc(x: number): number {
  if (Math.abs(x) < 1e-12) return 1;
  const px = Math.PI * x;
  return Math.sin(px) / px;
}

/**
 * 4-term Blackman-Harris window (~ -92 dB sidelobe attenuation).
 * Defined for d in [-halfWidth, +halfWidth], 0 outside.
 */
function blackmanHarris(d: number, halfWidth: number): number {
  if (d < -halfWidth || d > halfWidth) return 0;
  const u = (d + halfWidth) / (2 * halfWidth);
  const twoPiU = 2 * Math.PI * u;
  return (
    0.35875 -
    0.48829 * Math.cos(twoPiU) +
    0.14128 * Math.cos(2 * twoPiU) -
    0.01168 * Math.cos(3 * twoPiU)
  );
}

function buildKernelForFrac(
  frac: number,
  halfWidth: number,
  fcNorm: number,
): Float32Array {
  const tapCount = 2 * halfWidth + 1;
  const kernel = new Float32Array(tapCount);
  let sum = 0;

  for (let j = 0; j < tapCount; j++) {
    const d = j - halfWidth - frac;
    const w = blackmanHarris(d, halfWidth);
    if (w === 0) {
      kernel[j] = 0;
      continue;
    }
    const val = 2 * fcNorm * sinc(2 * fcNorm * d) * w;
    kernel[j] = val;
    sum += val;
  }

  if (Math.abs(sum) > 1e-12) {
    for (let j = 0; j < tapCount; j++) {
      kernel[j] = kernel[j]! / sum;
    }
  }

  return kernel;
}

export interface ResamplerOptions {
  inputRate: number;
  targetRate?: number;
  cutoffHz?: number;
}

export class StreamingResampler {
  readonly inputRate: number;
  readonly targetRate: number;
  readonly cutoffHz: number;
  readonly latencySeconds: number;

  private readonly bypass: boolean;
  private readonly halfWidth: number;
  private readonly tapCount: number;
  private readonly stepNum: number;
  private readonly stepDen: number;
  private readonly exactPolyphase: boolean;
  private readonly phaseKernels: Float32Array[];

  private buffer: Float32Array;
  private bufLen: number;
  private phaseInt: number;
  private phaseFracNum: number;

  constructor(options: ResamplerOptions) {
    const inputRate = options.inputRate;
    const targetRate = options.targetRate ?? TARGET_SAMPLE_RATE;

    if (!Number.isFinite(inputRate) || inputRate <= 0) {
      throw new RangeError(`Invalid inputRate: ${inputRate}`);
    }
    if (!Number.isFinite(targetRate) || targetRate <= 0) {
      throw new RangeError(`Invalid targetRate: ${targetRate}`);
    }

    this.inputRate = inputRate;
    this.targetRate = targetRate;

    const requestedCutoff = options.cutoffHz ?? DEFAULT_CUTOFF_HZ;
    const maxSafeCutoff = 0.48 * Math.min(inputRate, targetRate);
    this.cutoffHz = Math.min(requestedCutoff, maxSafeCutoff);

    const roundedIn = Math.round(inputRate);
    const roundedOut = Math.round(targetRate);
    const isExactIntRates =
      Math.abs(inputRate - roundedIn) < 1e-9 &&
      Math.abs(targetRate - roundedOut) < 1e-9;

    if (isExactIntRates && roundedIn === roundedOut) {
      this.bypass = true;
      this.halfWidth = 0;
      this.tapCount = 1;
      this.stepNum = 1;
      this.stepDen = 1;
      this.exactPolyphase = true;
      this.phaseKernels = [];
      this.buffer = new Float32Array(0);
      this.bufLen = 0;
      this.phaseInt = 0;
      this.phaseFracNum = 0;
      this.latencySeconds = 0;
      return;
    }

    this.bypass = false;

    if (isExactIntRates) {
      const g = gcd(roundedIn, roundedOut);
      this.stepNum = roundedIn / g;
      this.stepDen = roundedOut / g;
    } else {
      // Scale fractional rates to 1e-3 Hz integer precision
      const scale = 1000;
      const inScaled = Math.round(inputRate * scale);
      const outScaled = Math.round(targetRate * scale);
      const g = gcd(inScaled, outScaled);
      this.stepNum = inScaled / g;
      this.stepDen = outScaled / g;
    }

    const fcNorm = this.cutoffHz / inputRate;
    this.halfWidth = Math.max(16, Math.ceil(ZERO_CROSSINGS / (2 * fcNorm)));
    this.tapCount = 2 * this.halfWidth + 1;
    this.latencySeconds = this.halfWidth / inputRate;

    if (this.stepDen <= MAX_EXACT_POLYPHASE_PHASES) {
      this.exactPolyphase = true;
      this.phaseKernels = new Array<Float32Array>(this.stepDen);
      for (let p = 0; p < this.stepDen; p++) {
        this.phaseKernels[p] = buildKernelForFrac(
          p / this.stepDen,
          this.halfWidth,
          fcNorm,
        );
      }
    } else {
      this.exactPolyphase = false;
      // +1 entry for frac = 1.0 interpolation endpoint
      this.phaseKernels = new Array<Float32Array>(INTERP_TABLE_PHASES + 1);
      for (let p = 0; p <= INTERP_TABLE_PHASES; p++) {
        this.phaseKernels[p] = buildKernelForFrac(
          p / INTERP_TABLE_PHASES,
          this.halfWidth,
          fcNorm,
        );
      }
    }

    // Causal zero-prefill of 2 * halfWidth samples:
    // Output m=0 is centered at buffer index halfWidth, so the first real sample
    // sits at index 2 * halfWidth, giving causal delay halfWidth / inputRate and
    // exact output counts (N * targetRate / inputRate) for integer durations.
    this.bufLen = 2 * this.halfWidth;
    this.buffer = new Float32Array(Math.max(4096, this.bufLen * 4));
    this.phaseInt = this.halfWidth;
    this.phaseFracNum = 0;
  }

  reset(): void {
    if (this.bypass) return;
    this.bufLen = 2 * this.halfWidth;
    this.buffer.fill(0, 0, this.bufLen);
    this.phaseInt = this.halfWidth;
    this.phaseFracNum = 0;
  }

  process(input: Float32Array): Float32Array {
    if (input.length === 0) {
      return new Float32Array(0);
    }

    if (this.bypass) {
      return new Float32Array(input);
    }

    const neededLen = this.bufLen + input.length;
    if (neededLen > this.buffer.length) {
      let nextCap = this.buffer.length;
      while (nextCap < neededLen) {
        nextCap *= 2;
      }
      const grown = new Float32Array(nextCap);
      grown.set(this.buffer.subarray(0, this.bufLen), 0);
      this.buffer = grown;
    }

    this.buffer.set(input, this.bufLen);
    this.bufLen = neededLen;

    const halfWidth = this.halfWidth;
    const tapCount = this.tapCount;
    const stepNum = this.stepNum;
    const stepDen = this.stepDen;
    const buf = this.buffer;
    const limit = this.bufLen - halfWidth;

    if (this.phaseInt >= limit) {
      return new Float32Array(0);
    }

    // Upper bound on number of output samples for pre-allocation
    const availableIn = limit - this.phaseInt;
    const maxOut =
      Math.floor(((availableIn * stepDen) + stepNum - 1) / stepNum) + 2;
    const out = new Float32Array(maxOut);
    let outIdx = 0;

    let phaseInt = this.phaseInt;
    let phaseFracNum = this.phaseFracNum;

    if (this.exactPolyphase) {
      const kernels = this.phaseKernels;
      while (phaseInt < limit) {
        const kernel = kernels[phaseFracNum]!;
        const start = phaseInt - halfWidth;
        let acc = 0;
        for (let j = 0; j < tapCount; j++) {
          acc += buf[start + j]! * kernel[j]!;
        }
        out[outIdx++] = acc;

        const nextNum = phaseFracNum + stepNum;
        const adv = Math.floor(nextNum / stepDen);
        phaseFracNum = nextNum - adv * stepDen;
        phaseInt += adv;
      }
    } else {
      const kernels = this.phaseKernels;
      while (phaseInt < limit) {
        const scaled = (phaseFracNum / stepDen) * INTERP_TABLE_PHASES;
        const idx0 = Math.floor(scaled);
        const alpha = scaled - idx0;
        const k0 = kernels[idx0]!;
        const k1 = kernels[idx0 + 1]!;
        const start = phaseInt - halfWidth;
        let acc0 = 0;
        let acc1 = 0;
        for (let j = 0; j < tapCount; j++) {
          const s = buf[start + j]!;
          acc0 += s * k0[j]!;
          acc1 += s * k1[j]!;
        }
        out[outIdx++] = acc0 + alpha * (acc1 - acc0);

        const nextNum = phaseFracNum + stepNum;
        const adv = Math.floor(nextNum / stepDen);
        phaseFracNum = nextNum - adv * stepDen;
        phaseInt += adv;
      }
    }

    // Compact sliding buffer: discard samples before next required leftmost tap
    const keepFrom = phaseInt - halfWidth;
    if (keepFrom > 0) {
      const remaining = this.bufLen - keepFrom;
      buf.copyWithin(0, keepFrom, this.bufLen);
      this.bufLen = remaining;
      phaseInt -= keepFrom;
    }

    this.phaseInt = phaseInt;
    this.phaseFracNum = phaseFracNum;

    return out.subarray(0, outIdx);
  }
}
