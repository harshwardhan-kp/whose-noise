import type { ReactNode } from 'react';
import type { RoutePath } from '../lib/router';
import { Label } from './Label';

interface ShellProps {
  activeRoute: RoutePath;
  onNavigate: (to: RoutePath) => void;
  children: ReactNode;
}

const NAV_ITEMS: { label: string; to: RoutePath }[] = [
  { label: 'demo', to: '/demo' },
  { label: 'live', to: '/live' },
  { label: 'record', to: '/record' },
  { label: 'club', to: '/club' },
];

export function Shell({ activeRoute, onNavigate, children }: ShellProps) {
  return (
    <div className="shell">
      <header className="shell-header">
        <button
          type="button"
          className="shell-wordmark"
          onClick={() => onNavigate('/')}
        >
          Whose noise
        </button>
        <nav className="shell-nav" aria-label="Primary">
          {NAV_ITEMS.map((item) => {
            const isCurrent = activeRoute === item.to;
            return (
              <button
                key={item.to}
                type="button"
                className="shell-nav-btn"
                aria-current={isCurrent ? 'page' : undefined}
                onClick={() => onNavigate(item.to)}
              >
                {item.label}
              </button>
            );
          })}
        </nav>
      </header>

      <main className="shell-main">{children}</main>

      <footer className="shell-footer">
        <Label>practice prototype</Label>
        <span>levels are estimates, not measurements</span>
      </footer>
    </div>
  );
}
