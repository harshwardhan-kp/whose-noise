import { useCallback, useEffect, useRef, useState } from 'react';
import { Label } from '../components/Label';
import { fetchDemo, fetchLiveState } from '../lib/api';
import { resolveClubDemoSettings } from '../lib/demoSettings';
import {
  getClubVerdictCopy,
  saveRecordCard,
  type ClubId,
} from '../lib/recordCard';
import { useAnimatedNumber } from '../lib/useAnimatedNumber';
import type { HealthResponse, SplitResult } from '../types/api';

interface ClubPageProps {
  health: HealthResponse | null;
}

interface ClubReading {
  result: SplitResult | null;
  waiting: string | null;
  capturedAtMs: number;
  isLive: boolean;
}

function readInitialClub(): ClubId {
  const raw = new URLSearchParams(window.location.search)
    .get('club')
    ?.toLowerCase();
  return raw === 'b' ? 'b' : 'a';
}

export function ClubPage({ health }: ClubPageProps) {
  const [club, setClub] = useState<ClubId>(readInitialClub);
  const [reading, setReading] = useState<ClubReading | null>(null);
  const [connectionLost, setConnectionLost] = useState(false);
  const [saving, setSaving] = useState(false);

  const demoSettingsRef = useRef(
    resolveClubDemoSettings(window.location.search),
  );
  const tickRef = useRef(0);
  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  // Sync ?club=a|b in URL without dropping any other query params
  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.set('club', club);
    const nextUrl = `${url.pathname}?${url.searchParams.toString()}`;
    if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
      window.history.replaceState(null, '', nextUrl);
    }
  }, [club]);

  const pollData = useCallback(
    async (isLive: boolean, force = false) => {
      if (!force && inFlightRef.current) return;
      if (force && abortRef.current) {
        abortRef.current.abort();
      }
      const controller = new AbortController();
      abortRef.current = controller;
      inFlightRef.current = true;

      try {
        if (isLive) {
          const state = await fetchLiveState(controller.signal);
          if (controller.signal.aborted) return;
          setReading({
            result: state.result,
            waiting: state.waiting,
            capturedAtMs: state.t || Date.now(),
            isLive: true,
          });
          setConnectionLost(false);
        } else {
          const t = tickRef.current;
          tickRef.current += 1;
          const q = demoSettingsRef.current;
          const res = await fetchDemo(
            { scene: q.scene, a: q.a, b: q.b, t },
            controller.signal,
          );
          if (controller.signal.aborted) return;
          setReading({
            result: res.result,
            waiting: null,
            capturedAtMs: Date.now(),
            isLive: false,
          });
          setConnectionLost(false);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setConnectionLost(true);
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          inFlightRef.current = false;
        }
      }
    },
    [],
  );

  // Wait until health resolves so demo and live modes are never mixed up
  useEffect(() => {
    if (health === null) return;
    const isLive = health.live;
    if (!isLive) {
      demoSettingsRef.current = resolveClubDemoSettings(window.location.search);
    }
    void pollData(isLive, true);

    const intervalMs = isLive ? 1000 : 2000;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void pollData(isLive, false);
    }, intervalMs);

    return () => {
      window.clearInterval(timer);
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
    };
  }, [health, pollData]);

  const result = reading?.result ?? null;
  const isLive = reading ? reading.isLive : health?.live === true;
  const clubSource = result
    ? club === 'a'
      ? result.sources.club_a
      : result.sources.club_b
    : null;

  const animatedDb = useAnimatedNumber(
    clubSource && clubSource.heard ? clubSource.db : null,
  );
  const animatedPct = useAnimatedNumber(
    clubSource && clubSource.heard && clubSource.share !== null
      ? Math.max(0, Math.min(1, clubSource.share)) * 100
      : null,
  );

  const verdictCopy = result ? getClubVerdictCopy(result, club) : null;

  const handleSave = async () => {
    if (!reading || !reading.result || saving) return;
    // Snapshot the exact values currently on screen before async rendering
    const snapshot = {
      club,
      result: reading.result,
      capturedAtMs: reading.capturedAtMs,
      isLive: reading.isLive,
    };
    setSaving(true);
    try {
      await saveRecordCard(snapshot);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="page-enter club-page">
      <div className="club-topbar">
        <div className="club-switch" role="group" aria-label="Choose club">
          <button
            type="button"
            className={`club-switch-btn${club === 'a' ? ' club-switch-btn--active' : ''}`}
            aria-pressed={club === 'a'}
            onClick={() => setClub('a')}
          >
            Club A
          </button>
          <button
            type="button"
            className={`club-switch-btn${club === 'b' ? ' club-switch-btn--active' : ''}`}
            aria-pressed={club === 'b'}
            onClick={() => setClub('b')}
          >
            Club B
          </button>
        </div>

        <span className="club-source-tag">
          {health === null ? (
            '\u00A0'
          ) : isLive ? (
            <span className="club-source-live">live phones</span>
          ) : (
            <Label>demo, generated audio</Label>
          )}
        </span>
      </div>

      <section className="sentence-block" aria-label="Club verdict">
        <h1 className="sentence-headline">
          {verdictCopy ? (
            <>
              {verdictCopy.before}
              <em
                className={`sentence-em${
                  verdictCopy.accent ? ' sentence-em--accent' : ''
                }`}
              >
                {verdictCopy.em}
              </em>
              {verdictCopy.after}
            </>
          ) : (
            <>
              <em className="sentence-em">Listening</em>.
            </>
          )}
        </h1>

        {!result && reading?.waiting && (
          <p className="sentence-sub">{reading.waiting}</p>
        )}
      </section>

      {connectionLost && (
        <div className="status-bar" role="alert">
          <Label tone="ink">connection lost</Label>
          <span>showing last reading</span>
        </div>
      )}

      <section className="club-metric" aria-label="Estimated level at the home">
        {result && result.verdict === 'cant_tell' ? (
          <p className="club-explanation">
            {result.reason ??
              'Both clubs sound too similar to separate at the home.'}
          </p>
        ) : result && clubSource && clubSource.heard && clubSource.db !== null ? (
          <>
            <p className="club-db">
              est. {Math.round(animatedDb ?? clubSource.db)} dB
            </p>
            <p className="club-share">
              {Math.round(animatedPct ?? (clubSource.share ?? 0) * 100)}% of the
              sound energy at the home
            </p>
          </>
        ) : result && clubSource?.has_ref === false ? (
          <p className="club-not-heard">so its share is unknown</p>
        ) : result ? (
          <p className="club-not-heard">not heard at the home</p>
        ) : (
          <p className="club-not-heard">waiting for reading</p>
        )}
      </section>

      <div className="club-actions">
        <button
          type="button"
          className="action-btn club-save-btn"
          disabled={!result || saving || clubSource?.has_ref === false}
          onClick={() => void handleSave()}
        >
          {saving ? 'saving…' : 'save the record'}
        </button>
      </div>
    </div>
  );
}
