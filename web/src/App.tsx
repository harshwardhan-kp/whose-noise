import { useCallback, useEffect, useState } from 'react';
import { Label } from './components/Label';
import { Shell } from './components/Shell';
import { fetchHealth } from './lib/api';
import { usePathname, type RoutePath } from './lib/router';
import { DemoPage } from './pages/DemoPage';
import { PlaceholderPage } from './pages/PlaceholderPage';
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
  } else if (effectiveRoute === '/demo') {
    content = <DemoPage key="demo" />;
  } else if (effectiveRoute === '/live') {
    content = (
      <PlaceholderPage
        key="live"
        title="Live dashboard is"
        emphasis="next"
        note="This page will show live readings from connected phones on the laptop server."
        onNavigate={navigate}
      />
    );
  } else if (effectiveRoute === '/record') {
    content = (
      <PlaceholderPage
        key="record"
        title="Phone recorder is"
        emphasis="next"
        note="This page will stream microphone audio from each phone role."
        onNavigate={navigate}
      />
    );
  } else {
    content = (
      <PlaceholderPage
        key="club"
        title="Club view is"
        emphasis="next"
        note="This page will display per-club status and pairing links."
        onNavigate={navigate}
      />
    );
  }

  return (
    <Shell activeRoute={effectiveRoute} onNavigate={navigate}>
      {content}
    </Shell>
  );
}
