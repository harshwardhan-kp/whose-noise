import QRCode from 'qrcode';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Bars } from '../components/Bars';
import { History } from '../components/History';
import { Label } from '../components/Label';
import { Sentence } from '../components/Sentence';
import { fetchLiveInfo, fetchLiveState, postLiveReset } from '../lib/api';
import type { RoutePath } from '../lib/router';
import type {
  HealthResponse,
  LiveInfoResponse,
  LiveStateResponse,
  Role,
} from '../types/api';

interface LivePageProps {
  health: HealthResponse | null;
  onNavigate: (to: RoutePath) => void;
}

const POLL_MS = 1000;
const MAX_HISTORY = 30;

const PHONE_ROLES: { id: Role; label: string }[] = [
  { id: 'club_a', label: 'club A' },
  { id: 'club_b', label: 'club B' },
  { id: 'home', label: 'home' },
];

export function LivePage({ health, onNavigate }: LivePageProps) {
  const [liveState, setLiveState] = useState<LiveStateResponse | null>(null);
  const [liveInfo, setLiveInfo] = useState<LiveInfoResponse | null>(null);
  const [connectionLost, setConnectionLost] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [qrSvg, setQrSvg] = useState<string | null>(null);

  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const isLive = health?.live === true;

  const pollOnce = useCallback(async (force = false) => {
    if (!force && inFlightRef.current) return;
    if (force && abortRef.current) {
      abortRef.current.abort();
    }

    const controller = new AbortController();
    abortRef.current = controller;
    inFlightRef.current = true;

    try {
      const next = await fetchLiveState(controller.signal);
      if (controller.signal.aborted || !mountedRef.current) return;
      setLiveState(next);
      setConnectionLost(false);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (!mountedRef.current) return;
      setConnectionLost(true);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        inFlightRef.current = false;
      }
    }
  }, []);

  // Poll /api/live/state every second when live is enabled
  useEffect(() => {
    mountedRef.current = true;
    if (!isLive) return;

    void pollOnce(true);
    const timer = window.setInterval(() => {
      void pollOnce(false);
    }, POLL_MS);

    return () => {
      mountedRef.current = false;
      window.clearInterval(timer);
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
    };
  }, [isLive, pollOnce]);

  // Fetch /api/live/info once when live is enabled
  useEffect(() => {
    if (!isLive) return;
    const controller = new AbortController();
    fetchLiveInfo(controller.signal)
      .then((info) => {
        if (!controller.signal.aborted) {
          setLiveInfo(info);
        }
      })
      .catch(() => {
        // Non-fatal; QR section handles missing URL gracefully
      });
    return () => controller.abort();
  }, [isLive]);

  const primaryBaseUrl = liveInfo?.urls?.[0]?.replace(/\/+$/, '') ?? null;
  const recordUrl = primaryBaseUrl ? `${primaryBaseUrl}/record` : null;

  // Render QR code (ink on paper)
  useEffect(() => {
    if (!recordUrl) {
      setQrSvg(null);
      return;
    }
    let cancelled = false;
    QRCode.toString(recordUrl, {
      type: 'svg',
      margin: 1,
      width: 180,
      color: {
        dark: '#0D0D0D',
        light: '#EEEEEE',
      },
    })
      .then((svg) => {
        if (!cancelled) setQrSvg(svg);
      })
      .catch(() => {
        if (!cancelled) setQrSvg(null);
      });
    return () => {
      cancelled = true;
    };
  }, [recordUrl]);

  const handleReset = async () => {
    if (resetting) return;
    setResetting(true);
    try {
      await postLiveReset();
      await pollOnce(true);
    } catch {
      setConnectionLost(true);
    } finally {
      setResetting(false);
    }
  };

  if (health !== null && !health.live) {
    return (
      <div className="page-enter placeholder-page">
        <Label>live mode</Label>
        <h1 className="sentence-headline">
          Live mode runs from a <em className="sentence-em">laptop</em>.
        </h1>
        <p className="sentence-sub">
          This hosted site only runs the generated-audio demo.
        </p>
        <p className="live-offline-note">
          Start the server on a laptop over local Wi-Fi to connect phones and
          compare clubs live.
        </p>
        <div>
          <a
            href="/demo"
            className="action-btn live-demo-link"
            onClick={(e) => {
              e.preventDefault();
              onNavigate('/demo');
            }}
          >
            open demo
          </a>
        </div>
      </div>
    );
  }

  const roles = liveState?.roles ?? null;
  const hasEnoughPhones = Boolean(
    roles &&
      roles.home.connected &&
      (roles.club_a.connected || roles.club_b.connected),
  );
  const emptyMode = hasEnoughPhones ? 'listening' : 'waiting_phones';

  return (
    <div className="page-enter">
      <div className="demo-grid">
        <div className="demo-primary">
          <Sentence
            result={liveState ? liveState.result : null}
            loading={!liveState}
            emptyMode={emptyMode}
            emptySubtitle={liveState?.waiting ?? null}
          />

          {connectionLost && (
            <div className="status-bar" role="alert">
              <Label tone="ink">connection lost</Label>
              <span>showing last reading</span>
            </div>
          )}

          <Bars result={liveState ? liveState.result : null} truth={null} />

          <div className="live-history-wrap">
            <History
              points={liveState ? liveState.history : []}
              maxColumns={MAX_HISTORY}
              label="last minute"
            />
          </div>
        </div>

        <aside className="demo-aside" aria-label="Connected phones and pairing">
          <section className="live-phones-section" aria-label="Phones">
            <Label>phones</Label>
            <ul className="live-phone-list">
              {PHONE_ROLES.map((item) => {
                const status = roles ? roles[item.id] : null;
                const connected = status?.connected ?? false;
                const level = status?.level_db ?? null;
                return (
                  <li key={item.id} className="live-phone-row">
                    <span className="live-phone-left">
                      <span
                        className={`state-square ${
                          connected
                            ? 'state-square--connected'
                            : 'state-square--disconnected'
                        }`}
                        aria-hidden="true"
                      />
                      <span className="live-phone-name">{item.label}</span>
                    </span>
                    <span className="live-phone-level">
                      {connected
                        ? level !== null
                          ? `est. ${Math.round(level)} dB`
                          : 'connected'
                        : 'not connected'}
                    </span>
                  </li>
                );
              })}
            </ul>
            {liveState?.waiting && (
              <p className="live-waiting-text">{liveState.waiting}</p>
            )}
          </section>

          {recordUrl && (
            <section className="live-qr-section" aria-label="Connect a phone">
              <Label>connect a phone</Label>
              {qrSvg && (
                <div
                  className="live-qr-box"
                  role="img"
                  aria-label={`QR code for ${recordUrl}`}
                  dangerouslySetInnerHTML={{ __html: qrSvg }}
                />
              )}
              <p className="live-qr-url">{recordUrl}</p>
            </section>
          )}

          <div className="live-actions">
            <button
              type="button"
              className="action-btn"
              disabled={resetting}
              onClick={() => void handleReset()}
            >
              {resetting ? 'resetting…' : 'reset'}
            </button>
          </div>
        </aside>
      </div>
    </div>
  );
}
