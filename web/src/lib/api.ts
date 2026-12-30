import type { DemoResponse, HealthResponse, SceneId } from '../types/api';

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

export function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return fetchJson<HealthResponse>('/api/health', signal);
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
