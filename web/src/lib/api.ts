import type {
  DemoResponse,
  HealthResponse,
  LiveInfoResponse,
  LiveStateResponse,
  Role,
  SceneId,
  TimeResponse,
} from '../types/api';

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!res.ok) {
    throw new ApiError(`Request failed (${res.status})`, res.status);
  }
  return (await res.json()) as T;
}

async function postJson<T>(
  url: string,
  opts?: { signal?: AbortSignal; keepalive?: boolean },
): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Accept: 'application/json' },
    signal: opts?.signal,
    keepalive: opts?.keepalive,
  });
  if (!res.ok) {
    throw new ApiError(`Request failed (${res.status})`, res.status);
  }
  const text = await res.text();
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

export function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return fetchJson<HealthResponse>('/api/health', signal);
}

export function fetchTime(signal?: AbortSignal): Promise<TimeResponse> {
  return fetchJson<TimeResponse>('/api/time', signal);
}

export function fetchDemo(
  params: { scene: SceneId; a: number; b: number; t: number },
  signal?: AbortSignal,
): Promise<DemoResponse> {
  const q = new URLSearchParams({
    scene: params.scene,
    a: String(params.a),
    b: String(params.b),
    t: String(params.t),
  });
  return fetchJson<DemoResponse>(`/api/demo?${q.toString()}`, signal);
}

export function fetchLiveState(
  signal?: AbortSignal,
): Promise<LiveStateResponse> {
  return fetchJson<LiveStateResponse>('/api/live/state', signal);
}

export function fetchLiveInfo(
  signal?: AbortSignal,
): Promise<LiveInfoResponse> {
  return fetchJson<LiveInfoResponse>('/api/live/info', signal);
}

export function postLiveReset(signal?: AbortSignal): Promise<{ ok?: boolean }> {
  return postJson<{ ok?: boolean }>('/api/live/reset', { signal });
}

export function postLiveStop(
  role: Role,
  clientId?: string,
  opts?: { keepalive?: boolean },
): Promise<{ ok?: boolean }> {
  const q = new URLSearchParams({ role });
  if (clientId) q.set('client', clientId);
  return postJson<{ ok?: boolean }>(`/api/live/stop?${q.toString()}`, {
    keepalive: opts?.keepalive,
  });
}
