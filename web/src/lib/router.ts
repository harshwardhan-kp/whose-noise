import { useCallback, useEffect, useState } from 'react';

export type RoutePath = '/' | '/demo' | '/live' | '/record' | '/club';

function normalizePath(raw: string): RoutePath {
  const clean = raw.replace(/\/+$/, '') || '/';
  if (
    clean === '/' ||
    clean === '/demo' ||
    clean === '/live' ||
    clean === '/record' ||
    clean === '/club'
  ) {
    return clean;
  }
  return '/demo';
}

export function usePathname() {
  const [pathname, setPathname] = useState<RoutePath>(() =>
    normalizePath(window.location.pathname),
  );

  useEffect(() => {
    const onPopState = () => {
      setPathname(normalizePath(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((to: RoutePath) => {
    const target = normalizePath(to);
    if (window.location.pathname !== target) {
      window.history.pushState(null, '', target);
      setPathname(target);
    }
  }, []);

  return { pathname, navigate };
}
