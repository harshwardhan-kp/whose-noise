import { describe, expect, it } from 'vitest';
import {
  BoundedChunkQueue,
  MAX_QUEUED_CHUNKS,
  selectBestClockOffset,
} from './transport';

describe('clock offset estimation', () => {
  it('picks the sample with smallest RTT and uses midpoint', () => {
    const samples = [
      { t0: 100, t1: 180, serverT: 1000150 }, // rtt 80
      { t0: 200, t1: 210, serverT: 1000205 }, // rtt 10 (best! mid = 205, offset = 1000000)
      { t0: 300, t1: 350, serverT: 1000340 }, // rtt 50
      { t0: 400, t1: 420, serverT: 1000412 }, // rtt 20
      { t0: 500, t1: 590, serverT: 1000545 }, // rtt 90
      { t0: 600, t1: 630, serverT: 1000615 }, // rtt 30
      { t0: 700, t1: 715, serverT: 1000708 }, // rtt 15
      { t0: 800, t1: 840, serverT: 1000820 }, // rtt 40
    ];

    const est = selectBestClockOffset(samples);
    expect(est.rttMs).toBe(10);
    expect(est.offsetMs).toBe(1000000);
  });
});

describe('BoundedChunkQueue', () => {
  it('keeps at most 3 s (15 chunks) and drops the oldest', () => {
    const q = new BoundedChunkQueue<number>(MAX_QUEUED_CHUNKS);
    for (let seq = 0; seq < 20; seq++) {
      q.push(seq);
    }

    expect(q.length).toBe(15);
    expect(q.droppedCount).toBe(5);

    const remaining: number[] = [];
    while (q.length > 0) {
      remaining.push(q.shift()!);
    }
    expect(remaining).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });
});
