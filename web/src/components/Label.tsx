import type { ReactNode } from 'react';

interface LabelProps {
  children: ReactNode;
  tone?: 'grey' | 'ink';
  className?: string;
}

export function Label({ children, tone = 'grey', className = '' }: LabelProps) {
  const toneClass = tone === 'ink' ? ' mono-label--ink' : '';
  return (
    <span className={`mono-label${toneClass}${className ? ` ${className}` : ''}`}>
      [{children}]
    </span>
  );
}
