import { useCallback, useEffect, useState } from 'react';
import { Label } from './components/Label';
import { Shell } from './components/Shell';
import { fetchHealth } from './lib/api';
import { usePathname, type RoutePath } from './lib/router';
import { ClubPage } from './pages/ClubPage';
import { DemoPage } from './pages/DemoPage';
import { LivePage } from './pages/LivePage';
import { RecordPage } from './pages/RecordPage';
import type { HealthResponse } from './types/api';

export function App() {
  const { pathname, navigate } = usePathname();
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);

  const loadHealth = useCallback((signal?: AbortSignal) => {
    setHealthError(null);
    fetchHealth(signal)
      .then((res) => {
        if (!signal?.aborted) {
          setHealth(res);
        }
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        const msg =
          err instanceof Error ? err.message : 'Could not reach server.';
        setHealthError(msg);
      });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    loadHealth(controller.signal);
    return () => controller.abort();
  }, [loadHealth]);

  const resolvedHealth: HealthResponse | null =
    health ?? (healthError ? { ok: false, live: false } : null);

  const effectiveRoute: RoutePath =
    pathname === '/' ? (health?.live ? '/live' : '/demo') : pathname;

  let content: React.ReactNode;

  if (pathname === '/' && healthError && !health) {
    content = (
      <div className="page-enter error-banner" role="alert">
        <Label tone="ink">error</Label>
        <h1 className="error-title">Server unavailable.</h1>
        <p className="error-detail">{healthError}</p>
        <button
          type="button"
          className="action-btn"
          onClick={() => loadHealth()}
        >
          retry
        </button>
      </div>
    );
  } else if (pathname === '/' && !health) {
    content = (
      <div className="page-enter">
        <p className="sentence-sub">Connecting…</p>
      </div>
    );
  } else if (effectiveRoute === '/demo') {
    content = <DemoPage key="demo" />;
  } else if (effectiveRoute === '/live') {
    content = (
      <LivePage key="live" health={resolvedHealth} onNavigate={navigate} />
    );
  } else if (effectiveRoute === '/record') {
    content = <RecordPage key="record" health={resolvedHealth} />;
  } else {
    content = <ClubPage key="club" health={resolvedHealth} />;
  }

  return (
    <Shell activeRoute={effectiveRoute} onNavigate={navigate}>
      {content}
    </Shell>
  );
}
