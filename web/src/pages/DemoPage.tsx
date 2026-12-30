import { useCallback, useEffect, useRef, useState } from 'react';
import { Bars } from '../components/Bars';
import { History } from '../components/History';
import { Label } from '../components/Label';
import { Sentence } from '../components/Sentence';
import { Wave } from '../components/Wave';
import { fetchDemo } from '../lib/api';
import {
  DEMO_SCENES,
  isSceneId,
  parseVolume,
  saveStoredDemoSettings,
} from '../lib/demoSettings';
import type { DemoResponse, HistoryPoint, SceneId } from '../types/api';

const SCENES = DEMO_SCENES;

const POLL_MS = 2000;
const DEBOUNCE_MS = 120;
const IDLE_PAUSE_MS = 3 * 60 * 1000;
const MAX_HISTORY = 30;

function readInitialParams(): { scene: SceneId; a: number; b: number } {
  const params = new URLSearchParams(window.location.search);
  const rawScene = params.get('scene');
  const scene: SceneId = isSceneId(rawScene) ? rawScene : 'a_louder';
  const preset = SCENES.find((s) => s.id === scene) ?? SCENES[0]!;
  return {
    scene,
    a: parseVolume(params.get('a'), preset.a),
    b: parseVolume(params.get('b'), preset.b),
  };
}

export function DemoPage() {
  const initial = useRef(readInitialParams());
  const [scene, setScene] = useState<SceneId>(initial.current.scene);
  const [volA, setVolA] = useState<number>(initial.current.a);
  const [volB, setVolB] = useState<number>(initial.current.b);

  const [data, setData] = useState<DemoResponse | null>(null);
  const [history, setHistory] = useState<HistoryPoint[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState<boolean>(false);

  const tickRef = useRef<number>(0);
  const abortRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const debounceTimerRef = useRef<number | null>(null);
  const lastInteractionRef = useRef<number>(Date.now());
  const queryRef = useRef({ scene, a: volA, b: volB });
  queryRef.current = { scene, a: volA, b: volB };

  // Sync URL query params with replaceState and persist to sessionStorage
  useEffect(() => {
    saveStoredDemoSettings({ scene, a: volA, b: volB });
    const url = new URL(window.location.href);
    url.searchParams.set('scene', scene);
    url.searchParams.set('a', String(volA));
    url.searchParams.set('b', String(volB));
    const nextUrl = `${url.pathname}?${url.searchParams.toString()}`;
    if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
      window.history.replaceState(null, '', nextUrl);
    }
  }, [scene, volA, volB]);

  const requestTick = useCallback(
    async (opts?: {
      scene?: SceneId;
      a?: number;
      b?: number;
      userChange?: boolean;
    }) => {
      // Background 2s ticks are skipped while a request is already in flight
      if (!opts?.userChange && inFlightRef.current) {
        return;
      }

      const q = {
        scene: opts?.scene ?? queryRef.current.scene,
        a: opts?.a ?? queryRef.current.a,
        b: opts?.b ?? queryRef.current.b,
      };
      const t = tickRef.current;
      tickRef.current += 1;

      if (opts?.userChange && abortRef.current) {
        abortRef.current.abort();
      }
      const controller = new AbortController();
      abortRef.current = controller;
      inFlightRef.current = true;

      try {
        const res = await fetchDemo({ ...q, t }, controller.signal);
        if (controller.signal.aborted) return;

        setData(res);
        setError(null);
        setHistory((prev) => {
          const point: HistoryPoint = {
            t: res.t,
            verdict: res.result.verdict,
            home_db: res.result.home_db,
            club_a: {
              db: res.result.sources.club_a.db,
              share: res.result.sources.club_a.share,
            },
            club_b: {
              db: res.result.sources.club_b.db,
              share: res.result.sources.club_b.share,
            },
            other: {
              db: res.result.sources.other.db,
              share: res.result.sources.other.share,
            },
            clubs_together_share: res.result.clubs_together.share,
          };
          return [...prev.slice(-(MAX_HISTORY - 1)), point];
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        const message =
          err instanceof Error ? err.message : 'Unable to reach demo API.';
        setError(message);
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          inFlightRef.current = false;
        }
      }
    },
    [],
  );

  const markActive = useCallback(() => {
    lastInteractionRef.current = Date.now();
    setPaused((wasPaused) => {
      if (wasPaused) {
        void requestTick({ userChange: true });
      }
      return false;
    });
  }, [requestTick]);

  // Initial fetch on mount
  useEffect(() => {
    void requestTick({ userChange: true });
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
    };
  }, [requestTick]);

  // Track user activity to resume from idle pause
  useEffect(() => {
    const onInteract = () => {
      lastInteractionRef.current = Date.now();
      setPaused((wasPaused) => {
        if (wasPaused) {
          void requestTick({ userChange: true });
          return false;
        }
        return false;
      });
    };

    window.addEventListener('pointerdown', onInteract, { passive: true });
    window.addEventListener('keydown', onInteract, { passive: true });
    window.addEventListener('pointermove', onInteract, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', onInteract);
      window.removeEventListener('keydown', onInteract);
      window.removeEventListener('pointermove', onInteract);
    };
  }, [requestTick]);

  // Poll every 2s while tab is visible; pause after 3 minutes of inactivity
  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastInteractionRef.current >= IDLE_PAUSE_MS) {
        setPaused(true);
        return;
      }
      if (!paused) {
        void requestTick();
      }
    }, POLL_MS);

    const onVisibility = () => {
      if (
        document.visibilityState === 'visible' &&
        !paused &&
        Date.now() - lastInteractionRef.current < IDLE_PAUSE_MS
      ) {
        void requestTick();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [paused, requestTick]);

  const scheduleSliderFetch = useCallback(
    (nextScene: SceneId, nextA: number, nextB: number) => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        void requestTick({
          scene: nextScene,
          a: nextA,
          b: nextB,
          userChange: true,
        });
      }, DEBOUNCE_MS);
    },
    [requestTick],
  );

  const handleSceneChange = (nextScene: SceneId) => {
    markActive();
    const preset = SCENES.find((s) => s.id === nextScene);
    if (!preset) return;
    setScene(nextScene);
    setVolA(preset.a);
    setVolB(preset.b);
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    void requestTick({
      scene: nextScene,
      a: preset.a,
      b: preset.b,
      userChange: true,
    });
  };

  const handleVolAChange = (nextA: number) => {
    markActive();
    setVolA(nextA);
    scheduleSliderFetch(scene, nextA, volB);
  };

  const handleVolBChange = (nextB: number) => {
    markActive();
    setVolB(nextB);
    scheduleSliderFetch(scene, volA, nextB);
  };

  return (
    <div className="page-enter">
      <div className="demo-grid demo-grid--phone-order">
        <div className="demo-top">
          {error && !data ? (
            <div className="error-banner" role="alert">
              <Label tone="ink">error</Label>
              <h1 className="error-title">Could not load demo reading.</h1>
              <p className="error-detail">{error}</p>
              <button
                type="button"
                className="action-btn"
                onClick={() => {
                  markActive();
                  void requestTick({ userChange: true });
                }}
              >
                retry
              </button>
            </div>
          ) : (
            <>
              <Sentence result={data ? data.result : null} loading={!data} />

              {error && (
                <div className="status-bar" role="alert">
                  <span>
                    <Label tone="ink">error</Label> {error}
                  </span>
                  <button
                    type="button"
                    className="action-btn"
                    onClick={() => {
                      markActive();
                      void requestTick({ userChange: true });
                    }}
                  >
                    retry
                  </button>
                </div>
              )}

              <Bars
                result={data ? data.result : null}
                truth={data ? data.truth : null}
              />
            </>
          )}
        </div>

        <aside className="demo-aside" aria-label="Demo controls">
          <fieldset className="control-fieldset">
            <legend className="control-legend">Pick a scene</legend>
            <div className="scene-list" role="radiogroup" aria-label="Pick a scene">
              {SCENES.map((item) => (
                <label key={item.id} className="scene-option">
                  <input
                    type="radio"
                    name="scene"
                    value={item.id}
                    className="scene-radio"
                    checked={scene === item.id}
                    onChange={() => handleSceneChange(item.id)}
                  />
                  <span className="scene-indicator" aria-hidden="true" />
                  <span className="scene-text">{item.label}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="sliders-group">
            <div className="slider-field">
              <div className="slider-head">
                <label htmlFor="slider-club-a" className="slider-label">
                  club A volume
                </label>
                <span className="slider-value">
                  {volA === 0 ? 'off' : volA}
                </span>
              </div>
              <input
                id="slider-club-a"
                type="range"
                min={0}
                max={100}
                step={1}
                value={volA}
                className="range-input"
                aria-valuetext={volA === 0 ? 'off' : `${volA} out of 100`}
                onChange={(e) => handleVolAChange(Number(e.target.value))}
              />
            </div>

            <div className="slider-field">
              <div className="slider-head">
                <label htmlFor="slider-club-b" className="slider-label">
                  club B volume
                </label>
                <span className="slider-value">
                  {volB === 0 ? 'off' : volB}
                </span>
              </div>
              <input
                id="slider-club-b"
                type="range"
                min={0}
                max={100}
                step={1}
                value={volB}
                className="range-input"
                aria-valuetext={volB === 0 ? 'off' : `${volB} out of 100`}
                onChange={(e) => handleVolBChange(Number(e.target.value))}
              />
            </div>
          </div>

          {paused && (
            <div className="status-bar" role="status">
              <span>
                <Label tone="ink">paused</Label> move something to continue
              </span>
              <button
                type="button"
                className="action-btn"
                onClick={markActive}
              >
                resume
              </button>
            </div>
          )}
        </aside>

        {!(error && !data) && (
          <div className="demo-lower">
            <History points={history} maxColumns={MAX_HISTORY} label="last minute" />

            <section className="waves-section" aria-label="Audio waveforms">
              <Label>waveforms</Label>
              <div className="waves-grid">
                <Wave label="home" samples={data ? data.waves.home : null} delayMs={0} />
                <Wave
                  label="club A"
                  samples={data ? data.waves.club_a : null}
                  delayMs={400}
                />
                <Wave
                  label="club B"
                  samples={data ? data.waves.club_b : null}
                  delayMs={800}
                />
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
