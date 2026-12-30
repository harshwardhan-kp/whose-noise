import { Label } from './Label';

interface WaveProps {
  label: string;
  samples: number[] | null;
  delayMs?: number;
}

export function Wave({ label, samples, delayMs = 0 }: WaveProps) {
  const width = 240;
  const height = 44;
  const midY = height / 2;

  const points = samples && samples.length > 0 ? samples : null;

  let pathD = `M 0 ${midY} L ${width} ${midY}`;
  if (points) {
    const n = points.length;
    const step = width / Math.max(1, n - 1);
    const parts: string[] = [];
    for (let i = 0; i < n; i++) {
      const amp = Math.max(0.01, Math.min(1, points[i] ?? 0));
      const x = (i * step).toFixed(2);
      const half = amp * (midY - 3);
      parts.push(`M ${x} ${(midY - half).toFixed(2)} L ${x} ${(midY + half).toFixed(2)}`);
    }
    pathD = parts.join(' ');
  }

  return (
    <div className="wave-item">
      <Label>{label}</Label>
      <svg
        className="wave-svg"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`${label} waveform`}
      >
        <line
          x1="0"
          y1={midY}
          x2={width}
          y2={midY}
          stroke="#BABABA"
          strokeWidth="0.75"
        />
        <g
          className="wave-path-group"
          style={delayMs ? { animationDelay: `${delayMs}ms` } : undefined}
        >
          <path
            d={pathD}
            fill="none"
            stroke="#0D0D0D"
            strokeWidth="1.2"
            vectorEffect="non-scaling-stroke"
          />
        </g>
      </svg>
    </div>
  );
}
