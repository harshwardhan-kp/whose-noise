import { useId } from 'react';
import { useAnimatedNumber } from '../lib/useAnimatedNumber';
import type { DemoTruth, SplitResult } from '../types/api';
import { Label } from './Label';

interface BarsProps {
  result: SplitResult | null;
  truth?: DemoTruth | null;
}

interface BarRowProps {
  name: string;
  share: number | null;
  db: number | null;
  truthShare?: number | null;
  accent?: boolean;
  hatched?: boolean;
  muted?: boolean;
  noPhone?: boolean;
  patternId: string;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function BarRow({
  name,
  share,
  db,
  truthShare = null,
  accent = false,
  hatched = false,
  muted = false,
  noPhone = false,
  patternId,
}: BarRowProps) {
  const pctTarget = share !== null ? clamp01(share) * 100 : null;
  const animPct = useAnimatedNumber(pctTarget);
  const animDb = useAnimatedNumber(db);

  const scale = share !== null ? clamp01(share) : 0;
  const fillClass = hatched
    ? 'bar-fill bar-fill--hatched'
    : accent
      ? 'bar-fill bar-fill--accent'
      : muted
        ? 'bar-fill bar-fill--muted'
        : 'bar-fill';

  return (
    <div className="bar-row">
      <span className={`bar-name${muted ? ' bar-name--muted' : ''}`}>{name}</span>

      <div
        className="bar-track"
        role="img"
        aria-label={`${name}: ${noPhone ? 'no phone' : pctTarget !== null ? `${Math.round(pctTarget)}%` : 'unavailable'}${
          db !== null ? `, estimated ${Math.round(db)} dB` : ''
        }`}
      >
        <div
          className={fillClass}
          style={{ transform: `scaleX(${scale})` }}
        >
          {hatched && (
            <svg
              className="bar-hatch-svg"
              aria-hidden="true"
              preserveAspectRatio="none"
            >
              <defs>
                <pattern
                  id={patternId}
                  width="8"
                  height="8"
                  patternUnits="userSpaceOnUse"
                  patternTransform="rotate(45)"
                >
                  <line
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="8"
                    stroke="#0D0D0D"
                    strokeWidth="1.25"
                  />
                </pattern>
              </defs>
              <rect width="100%" height="100%" fill={`url(#${patternId})`} />
            </svg>
          )}
        </div>

        {truthShare !== null && (
          <div
            className="bar-truth-tick"
            style={{ left: `${clamp01(truthShare) * 100}%` }}
            aria-hidden="true"
          />
        )}
      </div>

      <div className="bar-metrics">
        <span className="bar-pct">
          {animPct !== null && !noPhone ? `${Math.round(animPct)}%` : '—'}
        </span>
        <span className="bar-db">
          {noPhone
            ? 'no phone'
            : animDb !== null
              ? `est. ${Math.round(animDb)} dB`
              : share === null
                ? '\u00A0'
                : 'not heard'}
        </span>
      </div>
    </div>
  );
}

export function Bars({ result, truth = null }: BarsProps) {
  const baseId = useId();
  const verdict = result?.verdict ?? null;
  const isCantTell = verdict === 'cant_tell';

  const truthTogether =
    truth !== null ? clamp01(truth.club_a.share + truth.club_b.share) : null;

  return (
    <section className="bars-section" aria-label="Sound energy share by source">
      <div className="bars-header">
        <Label>share of sound energy</Label>
        {truth !== null && <Label>| true value</Label>}
      </div>

      <div className="bars-list">
        {isCantTell && result ? (
          <>
            <BarRow
              name="club A or B"
              share={result.clubs_together.share}
              db={result.clubs_together.db}
              truthShare={truthTogether}
              hatched
              patternId={`${baseId}-hatch`}
            />
            <BarRow
              name="other"
              share={result.sources.other.share}
              db={result.sources.other.db}
              truthShare={truth ? truth.other.share : null}
              muted
              patternId={`${baseId}-other`}
            />
          </>
        ) : (
          <>
            <BarRow
              name="club A"
              share={result ? result.sources.club_a.share : null}
              db={result ? result.sources.club_a.db : null}
              truthShare={truth ? truth.club_a.share : null}
              accent={verdict === 'club_a' || verdict === 'both'}
              noPhone={result?.sources.club_a.has_ref === false}
              patternId={`${baseId}-a`}
            />
            <BarRow
              name="club B"
              share={result ? result.sources.club_b.share : null}
              db={result ? result.sources.club_b.db : null}
              truthShare={truth ? truth.club_b.share : null}
              accent={verdict === 'club_b' || verdict === 'both'}
              noPhone={result?.sources.club_b.has_ref === false}
              patternId={`${baseId}-b`}
            />
            <BarRow
              name="other"
              share={result ? result.sources.other.share : null}
              db={result ? result.sources.other.db : null}
              truthShare={truth ? truth.other.share : null}
              accent={verdict === 'other'}
              muted={verdict !== 'other'}
              patternId={`${baseId}-c`}
            />
          </>
        )}
      </div>

      <p className="bars-caption">
        bars show share of sound energy. dB don&apos;t add up.
      </p>
    </section>
  );
}
