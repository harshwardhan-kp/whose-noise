/**
 * Live audio transport for /record:
 * - Estimates server clock offset via 8 round trips (min-RTT midpoint) over
 *   WS ping/pong or GET /api/time on the HTTP fallback path.
 * - Connects via WebSocket /ws/record?role=..&client=<random id>.
 * - Falls back to ordered POST /api/live/chunk?role=..&client=.. if WS does not
 *   open within 3 s or errors twice (iOS Safari self-signed cert compatibility).
 * - Reconnects with exponential backoff; caps unsent queue at 3 s (15 chunks),
 *   dropping the oldest while seq numbers continue advancing.
 * - On "replaced", stops immediately and does not reconnect.
 */

import { fetchTime, postLiveStop } from '../lib/api';
import type { Role } from '../types/api';

export const CLOCK_SYNC_ROUNDS = 8;
export const WS_OPEN_TIMEOUT_MS = 3000;
export const MAX_QUEUED_CHUNKS = 15; // 15 * 200 ms = 3.0 s
const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 5000;
const PING_TIMEOUT_MS = 2000;

export type TransportState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'replaced'
  | 'closed';

export interface ClockSample {
  t0: number;
  t1: number;
  serverT: number;
}

export interface ClockOffsetEstimate {
  offsetMs: number;
  rttMs: number;
}

/**
 * Given round-trip clock samples where t0/t1 are client monotonic ms
 * (performance.now()) and serverT is server Unix epoch ms, pick the sample
 * with the smallest RTT and return serverT - midpoint.
 */
export function selectBestClockOffset(
  samples: ClockSample[],
): ClockOffsetEstimate {
  if (samples.length === 0) {
    throw new Error('At least one clock sample is required');
  }

  let best = samples[0]!;
  let bestRtt = best.t1 - best.t0;

  for (let i = 1; i < samples.length; i++) {
    const s = samples[i]!;
    const rtt = s.t1 - s.t0;
    if (rtt < bestRtt) {
      best = s;
      bestRtt = rtt;
    }
  }

  const midpoint = (best.t0 + best.t1) / 2;
  return {
    offsetMs: best.serverT - midpoint,
    rttMs: bestRtt,
  };
}

/**
 * Bounded FIFO queue holding at most maxItems (default 15 = 3 s).
 * Drops oldest items on overflow while preserving caller-assigned seq numbers.
 */
export class BoundedChunkQueue<T> {
  private readonly items: T[] = [];
  readonly maxItems: number;
  droppedCount = 0;

  constructor(maxItems = MAX_QUEUED_CHUNKS) {
    this.maxItems = maxItems;
  }

  push(item: T): void {
    while (this.items.length >= this.maxItems) {
      this.items.shift();
      this.droppedCount += 1;
    }
    this.items.push(item);
  }

  peek(): T | undefined {
    return this.items[0];
  }

  shift(): T | undefined {
    return this.items.shift();
  }

  clear(): void {
    this.items.length = 0;
  }

  get length(): number {
    return this.items.length;
  }
}

export function generateClientId(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface LiveTransportCallbacks {
  onStateChange: (state: TransportState) => void;
  onClockOffset: (estimate: ClockOffsetEstimate) => void;
  onReplaced: () => void;
}

export class LiveTransport {
  readonly role: Role;
  readonly clientId: string;

  private readonly callbacks: LiveTransportCallbacks;
  private readonly queue = new BoundedChunkQueue<ArrayBuffer>(MAX_QUEUED_CHUNKS);

  private mode: 'ws' | 'http' = 'ws';
  private state: TransportState = 'connecting';
  private stopped = false;
  private replaced = false;

  private ws: WebSocket | null = null;
  private wsOpenTimer: number | null = null;
  private wsErrorCount = 0;
  private wsEverConnected = false;
  private wsReadyForAudio = false;

  private pendingPing: {
    t0: number;
    resolve: (serverT: number) => void;
    reject: (err: Error) => void;
    timer: number;
  } | null = null;

  private reconnectTimer: number | null = null;
  private backoffMs = INITIAL_BACKOFF_MS;

  private httpDrainActive = false;
  private httpSynced = false;
  private httpAbort: AbortController | null = null;

  constructor(role: Role, callbacks: LiveTransportCallbacks, clientId?: string) {
    this.role = role;
    this.clientId = clientId ?? generateClientId();
    this.callbacks = callbacks;
  }

  start(): void {
    this.stopped = false;
    this.replaced = false;
    this.setState('connecting');
    this.connectWebSocket();
  }

  enqueue(chunkBuffer: ArrayBuffer): void {
    if (this.stopped || this.replaced) return;
    this.queue.push(chunkBuffer);
    this.flush();
  }

  stop(notifyServer = true): void {
    if (this.stopped) return;
    this.stopped = true;
    const wasReplaced = this.replaced;

    this.clearTimers();
    this.rejectPendingPing(new Error('Transport stopped'));

    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close(1000, 'stopped');
      } catch {
        // Ignore close errors
      }
    }

    if (this.httpAbort) {
      this.httpAbort.abort();
      this.httpAbort = null;
    }

    this.wsReadyForAudio = false;
    this.queue.clear();

    if (!wasReplaced) {
      this.setState('closed');
      if (notifyServer) {
        void postLiveStop(this.role, this.clientId, { keepalive: true }).catch(
          () => {
            // Best effort stop notification
          },
        );
      }
    }
  }

  private setState(next: TransportState): void {
    if (this.state === next) return;
    this.state = next;
    this.callbacks.onStateChange(next);
  }

  private clearTimers(): void {
    if (this.wsOpenTimer !== null) {
      window.clearTimeout(this.wsOpenTimer);
      this.wsOpenTimer = null;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private rejectPendingPing(err: Error): void {
    if (!this.pendingPing) return;
    const p = this.pendingPing;
    this.pendingPing = null;
    window.clearTimeout(p.timer);
    p.reject(err);
  }

  private buildWsUrl(): string {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const q = new URLSearchParams({
      role: this.role,
      client: this.clientId,
    });
    return `${protocol}//${window.location.host}/ws/record?${q.toString()}`;
  }

  private buildChunkUrl(): string {
    const q = new URLSearchParams({
      role: this.role,
      client: this.clientId,
    });
    return `/api/live/chunk?${q.toString()}`;
  }

  private connectWebSocket(): void {
    if (this.stopped || this.replaced || this.mode !== 'ws') return;

    this.wsReadyForAudio = false;
    if (this.wsOpenTimer !== null) {
      window.clearTimeout(this.wsOpenTimer);
      this.wsOpenTimer = null;
    }

    let sock: WebSocket;
    try {
      sock = new WebSocket(this.buildWsUrl());
    } catch {
      this.wsErrorCount += 1;
      if (this.wsErrorCount >= 2 || !this.wsEverConnected) {
        this.switchToHttpFallback();
      } else {
        this.scheduleReconnect();
      }
      return;
    }

    this.ws = sock;
    let opened = false;
    let handledCloseOrFallback = false;

    this.wsOpenTimer = window.setTimeout(() => {
      this.wsOpenTimer = null;
      if (!opened && !this.stopped && !this.replaced && this.ws === sock) {
        handledCloseOrFallback = true;
        try {
          sock.close();
        } catch {
          // ignore
        }
        this.ws = null;
        this.switchToHttpFallback();
      }
    }, WS_OPEN_TIMEOUT_MS);

    sock.onopen = () => {
      if (this.ws !== sock || this.stopped || this.replaced) {
        try {
          sock.close();
        } catch {
          // ignore
        }
        return;
      }
      opened = true;
      if (this.wsOpenTimer !== null) {
        window.clearTimeout(this.wsOpenTimer);
        this.wsOpenTimer = null;
      }
      this.wsEverConnected = true;
      this.wsErrorCount = 0;
      this.backoffMs = INITIAL_BACKOFF_MS;

      void this.runWsClockSync(sock);
    };

    sock.onmessage = (event) => {
      if (this.ws !== sock || this.stopped) return;
      if (typeof event.data !== 'string') return;
      let msg: { type?: string; t0?: number; t?: number; seq?: number };
      try {
        msg = JSON.parse(event.data) as {
          type?: string;
          t0?: number;
          t?: number;
          seq?: number;
        };
      } catch {
        return;
      }

      if (msg.type === 'pong' && typeof msg.t === 'number') {
        if (this.pendingPing) {
          const p = this.pendingPing;
          if (msg.t0 === undefined || Math.abs(msg.t0 - p.t0) < 0.01) {
            this.pendingPing = null;
            window.clearTimeout(p.timer);
            p.resolve(msg.t);
          }
        }
      } else if (msg.type === 'replaced') {
        this.handleReplaced();
      }
    };

    sock.onerror = () => {
      if (this.ws !== sock || this.stopped || this.replaced) return;
      this.wsErrorCount += 1;
      if (!opened && this.wsErrorCount >= 2 && !handledCloseOrFallback) {
        handledCloseOrFallback = true;
        if (this.wsOpenTimer !== null) {
          window.clearTimeout(this.wsOpenTimer);
          this.wsOpenTimer = null;
        }
        try {
          sock.close();
        } catch {
          // ignore
        }
        this.ws = null;
        this.switchToHttpFallback();
      }
    };

    sock.onclose = () => {
      if (this.ws === sock) {
        this.ws = null;
      }
      if (this.wsOpenTimer !== null) {
        window.clearTimeout(this.wsOpenTimer);
        this.wsOpenTimer = null;
      }
      this.wsReadyForAudio = false;
      this.rejectPendingPing(new Error('WebSocket closed'));

      if (this.stopped || this.replaced || handledCloseOrFallback) return;

      if (!opened && this.wsErrorCount >= 2) {
        this.switchToHttpFallback();
        return;
      }

      if (this.wsEverConnected) {
        this.setState('reconnecting');
      }
      this.scheduleReconnect();
    };
  }

  private async runWsClockSync(sock: WebSocket): Promise<void> {
    const samples: ClockSample[] = [];

    for (let i = 0; i < CLOCK_SYNC_ROUNDS; i++) {
      if (
        this.stopped ||
        this.replaced ||
        this.ws !== sock ||
        sock.readyState !== WebSocket.OPEN
      ) {
        return;
      }

      const t0 = performance.now();
      try {
        const serverT = await this.sendPing(sock, t0);
        const t1 = performance.now();
        samples.push({ t0, t1, serverT });
      } catch {
        // Continue trying remaining rounds if socket is still open
      }
    }

    if (
      this.stopped ||
      this.replaced ||
      this.ws !== sock ||
      sock.readyState !== WebSocket.OPEN
    ) {
      return;
    }

    if (samples.length > 0) {
      const est = selectBestClockOffset(samples);
      this.callbacks.onClockOffset(est);
    }

    this.wsReadyForAudio = true;
    this.setState('connected');
    this.flush();
  }

  private sendPing(sock: WebSocket, t0: number): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        if (this.pendingPing && this.pendingPing.t0 === t0) {
          this.pendingPing = null;
          reject(new Error('Ping timeout'));
        }
      }, PING_TIMEOUT_MS);

      this.pendingPing = { t0, resolve, reject, timer };
      try {
        sock.send(JSON.stringify({ type: 'ping', t0 }));
      } catch (err) {
        this.pendingPing = null;
        window.clearTimeout(timer);
        reject(err instanceof Error ? err : new Error('Ping send failed'));
      }
    });
  }

  private switchToHttpFallback(): void {
    if (this.stopped || this.replaced) return;
    this.mode = 'http';
    this.wsReadyForAudio = false;
    this.backoffMs = INITIAL_BACKOFF_MS;
    void this.startHttpMode();
  }

  private async startHttpMode(): Promise<void> {
    if (this.stopped || this.replaced || this.mode !== 'http') return;

    const synced = await this.runHttpClockSync();
    if (this.stopped || this.replaced) return;

    if (!synced) {
      this.setState('reconnecting');
      this.scheduleReconnect();
      return;
    }

    this.httpSynced = true;
    this.backoffMs = INITIAL_BACKOFF_MS;
    this.setState('connected');
    this.flush();
  }

  private async runHttpClockSync(): Promise<boolean> {
    const samples: ClockSample[] = [];
    const controller = new AbortController();
    this.httpAbort = controller;

    for (let i = 0; i < CLOCK_SYNC_ROUNDS; i++) {
      if (this.stopped || this.replaced) return false;
      const t0 = performance.now();
      try {
        const res = await fetchTime(controller.signal);
        const t1 = performance.now();
        if (typeof res.t === 'number' && Number.isFinite(res.t)) {
          samples.push({ t0, t1, serverT: res.t });
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return false;
        }
      }
    }

    if (this.httpAbort === controller) {
      this.httpAbort = null;
    }

    if (samples.length === 0) {
      return false;
    }

    const est = selectBestClockOffset(samples);
    this.callbacks.onClockOffset(est);
    return true;
  }

  private flush(): void {
    if (this.stopped || this.replaced) return;

    if (this.mode === 'ws') {
      if (
        !this.ws ||
        this.ws.readyState !== WebSocket.OPEN ||
        !this.wsReadyForAudio
      ) {
        return;
      }
      while (this.queue.length > 0 && this.ws.readyState === WebSocket.OPEN) {
        const chunk = this.queue.peek();
        if (!chunk) break;
        try {
          this.ws.send(chunk);
          this.queue.shift();
        } catch {
          break;
        }
      }
      return;
    }

    if (this.mode === 'http' && this.httpSynced && !this.httpDrainActive) {
      void this.drainHttpQueue();
    }
  }

  private async drainHttpQueue(): Promise<void> {
    if (this.httpDrainActive || this.stopped || this.replaced) return;
    this.httpDrainActive = true;

    try {
      while (!this.stopped && !this.replaced && this.queue.length > 0) {
        const chunk = this.queue.peek();
        if (!chunk) break;

        const controller = new AbortController();
        this.httpAbort = controller;

        try {
          const res = await fetch(this.buildChunkUrl(), {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              Accept: 'application/json',
            },
            body: chunk,
            signal: controller.signal,
          });

          if (this.httpAbort === controller) {
            this.httpAbort = null;
          }

          if (res.status === 409) {
            this.handleReplaced();
            return;
          }

          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }

          const text = await res.text();
          if (text) {
            try {
              const parsed = JSON.parse(text) as {
                replaced?: boolean;
                type?: string;
              };
              if (parsed.replaced || parsed.type === 'replaced') {
                this.handleReplaced();
                return;
              }
            } catch {
              // Ignore non-JSON body
            }
          }

          // Pop only if this chunk is still at the head (wasn't evicted while in flight)
          if (this.queue.peek() === chunk) {
            this.queue.shift();
          }
          this.backoffMs = INITIAL_BACKOFF_MS;
          this.setState('connected');
        } catch (err) {
          if (this.httpAbort === controller) {
            this.httpAbort = null;
          }
          if (
            this.stopped ||
            this.replaced ||
            (err instanceof DOMException && err.name === 'AbortError')
          ) {
            return;
          }
          this.setState('reconnecting');
          await this.sleepBackoff();
        }
      }
    } finally {
      this.httpDrainActive = false;
    }
  }

  private sleepBackoff(): Promise<void> {
    const delay = this.backoffMs;
    this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs * 2);
    return new Promise<void>((resolve) => {
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null;
        resolve();
      }, delay);
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.replaced || this.reconnectTimer !== null) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs * 2);

    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || this.replaced) return;
      if (this.mode === 'ws') {
        this.connectWebSocket();
      } else {
        void this.startHttpMode();
      }
    }, delay);
  }

  private handleReplaced(): void {
    if (this.replaced) return;
    this.replaced = true;
    this.stopped = true;
    this.clearTimers();
    this.rejectPendingPing(new Error('Replaced'));
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
    if (this.httpAbort) {
      this.httpAbort.abort();
      this.httpAbort = null;
    }
    this.queue.clear();
    this.setState('replaced');
    this.callbacks.onReplaced();
  }
}
