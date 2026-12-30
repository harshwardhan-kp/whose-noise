import type { SceneId } from '../types/api';

export interface DemoSettings {
  scene: SceneId;
  a: number;
  b: number;
}

export const DEMO_SCENES: { id: SceneId; label: string; a: number; b: number }[] = [
  { id: 'a_louder', label: 'A louder', a: 80, b: 55 },
  { id: 'b_louder', label: 'B louder', a: 55, b: 80 },
  { id: 'same_song', label: 'same song in both', a: 75, b: 75 },
  { id: 'one_off', label: 'one club off', a: 80, b: 0 },
];

export const DEFAULT_DEMO_SETTINGS: DemoSettings = {
  scene: 'a_louder',
  a: 80,
  b: 55,
};

const STORAGE_KEY = 'whose-noise:demo-settings';

export function isSceneId(v: string | null | undefined): v is SceneId {
  return (
    v === 'a_louder' ||
    v === 'b_louder' ||
    v === 'same_song' ||
    v === 'one_off'
  );
}

export function parseVolume(raw: string | null, fallback: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function saveStoredDemoSettings(settings: DemoSettings): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage errors (private browsing, quota)
  }
}

export function loadStoredDemoSettings(): DemoSettings | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DemoSettings>;
    if (!isSceneId(parsed.scene)) return null;
    const preset =
      DEMO_SCENES.find((s) => s.id === parsed.scene) ?? DEMO_SCENES[0]!;
    const a =
      typeof parsed.a === 'number' && Number.isFinite(parsed.a)
        ? Math.max(0, Math.min(100, Math.round(parsed.a)))
        : preset.a;
    const b =
      typeof parsed.b === 'number' && Number.isFinite(parsed.b)
        ? Math.max(0, Math.min(100, Math.round(parsed.b)))
        : preset.b;
    return { scene: parsed.scene, a, b };
  } catch {
    return null;
  }
}

/**
 * Resolve demo settings for /club:
 * 1. URL query params (scene / a / b) when any are present
 * 2. Last demo settings from sessionStorage
 * 3. Default a_louder 80/55
 */
export function resolveClubDemoSettings(search: string): DemoSettings {
  const params = new URLSearchParams(search);
  const rawScene = params.get('scene');
  const rawA = params.get('a');
  const rawB = params.get('b');
  const hasUrlOverrides =
    isSceneId(rawScene) || rawA !== null || rawB !== null;

  const stored = loadStoredDemoSettings();
  const base = stored ?? DEFAULT_DEMO_SETTINGS;

  if (!hasUrlOverrides) {
    return base;
  }

  const scene: SceneId = isSceneId(rawScene) ? rawScene : base.scene;
  const preset = DEMO_SCENES.find((s) => s.id === scene) ?? DEMO_SCENES[0]!;
  const fallbackA = isSceneId(rawScene) ? preset.a : base.a;
  const fallbackB = isSceneId(rawScene) ? preset.b : base.b;

  return {
    scene,
    a: parseVolume(rawA, fallbackA),
    b: parseVolume(rawB, fallbackB),
  };
}
