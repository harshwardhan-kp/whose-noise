/**
 * DEV-ONLY MOCK SERVER (Vite plugin, never bundled into production).
 * Activated ONLY when environment variable MOCK=1 or MOCK=live during `vite` dev server.
 * Implements /api/health, /api/demo, /api/time, and /api/live/* per docs/CONTRACT.md.
 */
import type { Plugin } from 'vite';

type SceneId = 'a_louder' | 'b_louder' | 'same_song' | 'one_off';

const SCENE_DEFAULTS: Record<SceneId, { a: number; b: number }> = {
  a_louder: { a: 80, b: 55 },
  b_louder: { a: 55, b: 80 },
  same_song: { a: 75, b: 75 },
  one_off: { a: 80, b: 0 },
};

function mulberry32(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function energyToDb(e: number): number {
  return round1(10 * Math.log10(Math.max(e, 1e-12)) + 110);
}

function makeWave(amp: number, seed: number, phaseShift: number): number[] {
  const rand = mulberry32(seed);
  const out: number[] = new Array(120);
  const base = Math.max(0.015, Math.min(0.92, amp));
  for (let i = 0; i < 120; i++) {
    const x = i / 120;
    const envelope =
      0.55 +
      0.25 * Math.sin(x * Math.PI * 6 + phaseShift) +
      0.15 * Math.sin(x * Math.PI * 14 + phaseShift * 1.7);
    const jitter = 0.78 + rand() * 0.44;
    const val = Math.max(0.01, Math.min(1, base * envelope * jitter));
    out[i] = round3(val);
  }
  return out;
}

function buildMockDemo(sceneRaw: string | null, aRaw: string | null, bRaw: string | null, tRaw: string | null) {
  const scene: SceneId =
    sceneRaw === 'a_louder' ||
    sceneRaw === 'b_louder' ||
    sceneRaw === 'same_song' ||
    sceneRaw === 'one_off'
      ? sceneRaw
      : 'a_louder';

  const defaults = SCENE_DEFAULTS[scene];
  const a = clampInt(aRaw, defaults.a);
  const b = clampInt(bRaw, defaults.b);
  const t = Number.isFinite(Number(tRaw)) ? Math.floor(Number(tRaw)) : 0;

  const rand = mulberry32(hashSeed(`${scene}:${a}:${b}:${t}`));

  // Map 0..100 slider to acoustic energy at home (relative to 110 dB full-scale)
  // Slider 80 -> ~61 dB, slider 55 -> ~53 dB, slider 0 -> 0
  const sliderToEnergy = (v: number): number => {
    if (v <= 0) return 0;
    const db = 35 + (v / 100) * 33; // 35..68 dB
    return Math.pow(10, (db - 110) / 10);
  };

  const trueA = sliderToEnergy(a) * (0.94 + rand() * 0.12);
  const trueB = sliderToEnergy(b) * (0.94 + rand() * 0.12);
  // Ambient / other noise around ~51-55 dB normally, quieter when both clubs off
  const ambientDb = a === 0 && b === 0 ? 37.5 + rand() * 2.0 : 51.5 + rand() * 3.0;
  const trueOther = Math.pow(10, (ambientDb - 110) / 10);

  const trueTotal = trueA + trueB + trueOther;
  const truthShareA = trueA / trueTotal;
  const truthShareB = trueB / trueTotal;
  const truthShareOther = trueOther / trueTotal;

  const truth = {
    club_a: { db: trueA > 0 ? energyToDb(trueA) : null, share: round3(truthShareA) },
    club_b: { db: trueB > 0 ? energyToDb(trueB) : null, share: round3(truthShareB) },
    other: { db: energyToDb(trueOther), share: round3(truthShareOther) },
    home_db: energyToDb(trueTotal),
  };

  // Estimated energy has small realistic estimation error relative to truth
  const estA = trueA > 0 ? trueA * (0.9 + rand() * 0.2) : 0;
  const estB = trueB > 0 ? trueB * (0.9 + rand() * 0.2) : 0;
  const estOther = Math.max(trueTotal * 0.04, trueOther * (0.88 + rand() * 0.24));
  const estTotal = estA + estB + estOther;

  const homeDb = energyToDb(estTotal);
  const clubsTogetherEnergy = estA + estB;
  const clubsTogetherShare = round3(clubsTogetherEnergy / estTotal);
  const otherShare = round3(1 - clubsTogetherShare);

  const isSameSongCantTell = scene === 'same_song' && a > 10 && b > 10;

  let verdict: 'club_a' | 'club_b' | 'both' | 'other' | 'cant_tell' | 'quiet';
  let reason: string | null = null;
  let similarity = round3(0.02 + rand() * 0.08);

  if (homeDb < 42) {
    verdict = 'quiet';
    reason = 'Ambient noise is very low at home.';
  } else if (isSameSongCantTell) {
    verdict = 'cant_tell';
    similarity = round3(0.86 + rand() * 0.11);
    reason = 'Both clubs sound nearly identical, so their shares cannot be separated.';
  } else if (otherShare >= 0.5) {
    verdict = 'other';
    reason = null;
  } else if (estA > 0 && estB > 0 && Math.abs(energyToDb(estA) - energyToDb(estB)) <= 1.5) {
    verdict = 'both';
    reason = null;
  } else if (estA >= estB && estA > 0) {
    verdict = 'club_a';
    reason = null;
  } else if (estB > 0) {
    verdict = 'club_b';
    reason = null;
  } else {
    verdict = 'other';
    reason = null;
  }

  const shareA = round3(estA / estTotal);
  const shareB = round3(Math.max(0, 1 - shareA - otherShare));

  const result = {
    verdict,
    reason,
    home_db: homeDb,
    similarity,
    clubs_together: {
      db: clubsTogetherEnergy > 0 ? energyToDb(clubsTogetherEnergy) : null,
      share: clubsTogetherShare,
    },
    sources: {
      club_a: isSameSongCantTell
        ? { db: null, share: null, heard: true, delay_ms: round1(640 + rand() * 120) }
        : {
            db: estA > 0 ? energyToDb(estA) : null,
            share: estA > 0 ? shareA : 0,
            heard: estA > 0,
            delay_ms: estA > 0 ? round1(650 + rand() * 90) : null,
          },
      club_b: isSameSongCantTell
        ? { db: null, share: null, heard: true, delay_ms: round1(410 + rand() * 110) }
        : {
            db: estB > 0 ? energyToDb(estB) : null,
            share: estB > 0 ? shareB : 0,
            heard: estB > 0,
            delay_ms: estB > 0 ? round1(420 + rand() * 90) : null,
          },
      other: {
        db: energyToDb(estOther),
        share: otherShare,
        heard: true,
      },
    },
    window_s: 8.0,
  };

  const phase = t * 0.65;
  const ampA = a === 0 ? 0.02 : 0.14 + (a / 100) * 0.78;
  const ampB = b === 0 ? 0.02 : 0.14 + (b / 100) * 0.78;
  const ampHome = Math.min(0.95, 0.12 + Math.max(ampA, ampB) * 0.78);

  const waves = {
    home: makeWave(ampHome, hashSeed(`home:${scene}:${a}:${b}:${t}`), phase),
    club_a: makeWave(ampA, hashSeed(`a:${scene}:${a}:${t}`), phase + 0.9),
    club_b: makeWave(
      ampB,
      hashSeed(scene === 'same_song' ? `a:${scene}:${b}:${t}` : `b:${scene}:${b}:${t}`),
      scene === 'same_song' ? phase + 0.9 : phase + 2.1,
    ),
  };

  return {
    scene,
    a,
    b,
    t,
    truth,
    result,
    waves,
    compute_ms: Math.round(48 + rand() * 42),
  };
}

function clampInt(raw: string | null, fallback: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export interface MockApiOptions {
  live?: boolean;
}

export function mockApiPlugin(options: MockApiOptions = {}): Plugin {
  const isLive = Boolean(options.live);
  let liveTick = 0;
  const startTime = Date.now();
  let liveHistory: {
    t: number;
    verdict: string;
    home_db: number;
    club_a: { db: number | null; share: number | null };
    club_b: { db: number | null; share: number | null };
    other: { db: number | null; share: number | null };
  }[] = [];

  function seedLiveHistory() {
    liveHistory = [];
    const now = Date.now();
    for (let i = 24; i >= 1; i--) {
      const sample = buildMockDemo('a_louder', '82', '56', String(i));
      const r = sample.result;
      liveHistory.push({
        t: now - i * 1000,
        verdict: r.verdict,
        home_db: r.home_db,
        club_a: { db: r.sources.club_a.db, share: r.sources.club_a.share },
        club_b: { db: r.sources.club_b.db, share: r.sources.club_b.share },
        other: { db: r.sources.other.db, share: r.sources.other.share },
      });
    }
  }

  if (isLive) {
    seedLiveHistory();
  }

  return {
    name: 'whose-noise-dev-MOCK-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url) return next();
        const url = new URL(req.url, 'http://localhost');

        if (req.method === 'GET' && url.pathname === '/api/health') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true, live: isLive }));
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/time') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ t: Date.now() }));
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/demo') {
          const payload = buildMockDemo(
            url.searchParams.get('scene'),
            url.searchParams.get('a'),
            url.searchParams.get('b'),
            url.searchParams.get('t'),
          );
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(payload));
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/live/info') {
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              urls: ['https://192.168.1.42:8443'],
            }),
          );
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/live/reset') {
          liveHistory = [];
          liveTick = 0;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/live/stop') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/live/chunk') {
          const chunks: Buffer[] = [];
          req.on('data', (c: Buffer) => chunks.push(c));
          req.on('end', () => {
            const buf = Buffer.concat(chunks);
            const seq = buf.length >= 12 ? buf.readUInt32LE(8) : 0;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ ok: true, seq }));
          });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/live/state') {
          res.setHeader('Content-Type', 'application/json');
          if (!isLive) {
            res.end(
              JSON.stringify({
                t: Date.now(),
                roles: {
                  home: { connected: false, level_db: null },
                  club_a: { connected: false, level_db: null },
                  club_b: { connected: false, level_db: null },
                },
                waiting: 'Connect phones on the Record page to begin.',
                result: null,
                history: [],
              }),
            );
            return;
          }

          const now = Date.now();
          const sec = Math.floor((now - startTime) / 1000);
          liveTick += 1;
          const phase = sec % 24;
          const scene = phase < 12 ? 'a_louder' : phase < 18 ? 'b_louder' : 'a_louder';
          const aVol = scene === 'a_louder' ? '82' : '58';
          const bVol = scene === 'b_louder' ? '80' : '56';
          const sample = buildMockDemo(scene, aVol, bVol, String(liveTick + 100));
          const r = sample.result;

          liveHistory.push({
            t: now,
            verdict: r.verdict,
            home_db: r.home_db,
            club_a: { db: r.sources.club_a.db, share: r.sources.club_a.share },
            club_b: { db: r.sources.club_b.db, share: r.sources.club_b.share },
            other: { db: r.sources.other.db, share: r.sources.other.share },
          });
          if (liveHistory.length > 30) {
            liveHistory = liveHistory.slice(-30);
          }

          res.end(
            JSON.stringify({
              t: now,
              roles: {
                home: { connected: true, level_db: r.home_db },
                club_a: {
                  connected: true,
                  level_db: round1((r.sources.club_a.db ?? 60) + 19.4),
                },
                club_b: {
                  connected: true,
                  level_db: round1((r.sources.club_b.db ?? 54) + 18.2),
                },
              },
              waiting: null,
              result: r,
              history: liveHistory,
            }),
          );
          return;
        }

        next();
      });
    },
  };
}
