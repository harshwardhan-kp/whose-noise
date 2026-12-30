import { useId } from 'react';
import type { HistoryPoint } from '../types/api';
import { Label } from './Label';

interface HistoryProps {
  points: HistoryPoint[];
  maxColumns?: number;
  label?: string;
}

function clamp01(v: number | null | undefined): number {
  if (v === null || v === undefined || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

export function History({
  points,
  maxColumns = 30,
  label = 'last minute',
}: HistoryProps) {
  const patternId = useId();
  const visible = points.slice(-maxColumns);

  const colW = 8;
  const gap = 3;
  const height = 56;
  const totalWidth = maxColumns * colW + (maxColumns - 1) * gap;
  const startOffset = maxColumns - visible.length;

  return (
    <section className="history-section" aria-label="Recent verdict history">
      <div className="history-head">
        <Label>{label}</Label>
      </div>

      <svg
        className="history-svg"
        viewBox={`0 0 ${totalWidth} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`Last ${visible.length} readings`}
      >
        <defs>
          <pattern
            id={patternId}
            width="4"
            height="4"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line
              x1="0"
              y1="0"
              x2="0"
              y2="4"
              stroke="#5E5E5E"
              strokeWidth="1"
            />
          </pattern>
        </defs>

        {visible.map((pt, idx) => {
          const x = (startOffset + idx) * (colW + gap);

          if (pt.verdict === 'cant_tell') {
            return (
              <rect
                key={`${pt.t}-${idx}`}
                x={x + 0.5}
                y={0.5}
                width={colW - 1}
                height={height - 1}
                fill="none"
                stroke="#0D0D0D"
                strokeWidth="1"
              />
            );
          }

          if (pt.verdict === 'quiet') {
            return (
              <rect
                key={`${pt.t}-${idx}`}
                x={x + 0.5}
                y={height - 6.5}
                width={colW - 1}
                height={6}
                fill="none"
                stroke="#BABABA"
                strokeWidth="1"
              />
            );
          }

          const sA = clamp01(pt.club_a.share);
          const sB = clamp01(pt.club_b.share);
          const sOther = clamp01(pt.other.share);

          const segments: { share: number; fill: string; stroke?: string }[] = [
            {
              share: sA,
              fill:
                pt.verdict === 'club_a' || pt.verdict === 'both'
                  ? '#E10909'
                  : '#141414',
            },
            {
              share: sB,
              fill:
                pt.verdict === 'club_b' || pt.verdict === 'both'
                  ? '#E10909'
                  : `url(#${patternId})`,
              stroke:
                pt.verdict === 'club_b' || pt.verdict === 'both'
                  ? undefined
                  : '#5E5E5E',
            },
            {
              share: sOther,
              fill: pt.verdict === 'other' ? '#E10909' : '#EEEEEE',
              stroke: pt.verdict === 'other' ? undefined : '#BABABA',
            },
          ];

          // Stack from bottom upward: main (red) at bottom for visual clarity
          const ordered = [
            ...segments.filter((s) => s.fill === '#E10909'),
            ...segments.filter((s) => s.fill !== '#E10909'),
          ];

          let cursorY = height;
          return (
            <g key={`${pt.t}-${idx}`}>
              {ordered.map((seg, sIdx) => {
                const segH = seg.share * height;
                if (segH < 0.5) return null;
                cursorY -= segH;
                const y = Math.max(0, cursorY);
                return (
                  <rect
                    key={sIdx}
                    x={seg.stroke ? x + 0.5 : x}
                    y={seg.stroke ? y + 0.5 : y}
                    width={seg.stroke ? colW - 1 : colW}
                    height={Math.max(0.5, seg.stroke ? segH - 1 : segH)}
                    fill={seg.fill}
                    stroke={seg.stroke}
                    strokeWidth={seg.stroke ? 0.75 : undefined}
                  />
                );
              })}
            </g>
          );
        })}
      </svg>
    </section>
  );
}
