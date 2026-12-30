import { useEffect, useRef, useState } from 'react';
import { useAnimatedNumber } from '../lib/useAnimatedNumber';
import type { SplitResult, Verdict } from '../types/api';

interface SentenceProps {
  result: SplitResult | null;
  loading?: boolean;
  emptyMode?: 'demo' | 'listening' | 'waiting_phones';
  emptySubtitle?: string | null;
}

interface VerdictCopy {
  before: string;
  em: string;
  after: string;
  accent: boolean;
  plain: string;
}

function getVerdictCopy(verdict: Verdict): VerdictCopy {
  switch (verdict) {
    case 'club_a':
      return {
        before: 'Most of it is ',
        em: 'Club A',
        after: '.',
        accent: true,
        plain: 'Most of it is Club A.',
      };
    case 'club_b':
      return {
        before: 'Most of it is ',
        em: 'Club B',
        after: '.',
        accent: true,
        plain: 'Most of it is Club B.',
      };
    case 'both':
      return {
        before: "It's ",
        em: 'both',
        after: ' clubs, about equally.',
        accent: true,
        plain: "It's both clubs, about equally.",
      };
    case 'other':
      return {
        before: 'Most of it is something ',
        em: 'else',
        after: '.',
        accent: true,
        plain: 'Most of it is something else.',
      };
    case 'cant_tell':
      return {
        before: 'We ',
        em: "can't",
        after: ' tell the clubs apart.',
        accent: false,
        plain: "We can't tell the clubs apart.",
      };
    case 'quiet':
      return {
        before: "It's ",
        em: 'quiet',
        after: ' at home.',
        accent: false,
        plain: "It's quiet at home.",
      };
  }
}

export function Sentence({
  result,
  loading = false,
  emptyMode = 'demo',
  emptySubtitle = null,
}: SentenceProps) {
  const animatedHomeDb = useAnimatedNumber(result ? result.home_db : null);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const lastVerdictRef = useRef<Verdict | null>(null);

  useEffect(() => {
    if (!result) return;
    if (result.verdict !== lastVerdictRef.current) {
      lastVerdictRef.current = result.verdict;
      setLiveAnnouncement(getVerdictCopy(result.verdict).plain);
    }
  }, [result]);

  const copy = result ? getVerdictCopy(result.verdict) : null;

  let subtitle = '\u00A0';
  if (result) {
    if (result.verdict === 'cant_tell' && result.reason) {
      subtitle = result.reason;
    } else if (animatedHomeDb !== null) {
      subtitle = `about ${Math.round(animatedHomeDb)} dB at the home, est.`;
    }
  } else if (emptySubtitle) {
    subtitle = emptySubtitle;
  } else if (loading) {
    subtitle = 'Waiting for the first reading.';
  }

  return (
    <section className="sentence-block" aria-label="Current verdict">
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>

      <h1 className="sentence-headline">
        {copy ? (
          <>
            {copy.before}
            <em
              className={`sentence-em${copy.accent ? ' sentence-em--accent' : ''}`}
            >
              {copy.em}
            </em>
            {copy.after}
          </>
        ) : emptyMode === 'waiting_phones' ? (
          <>
            Waiting for <em className="sentence-em">phones</em>.
          </>
        ) : emptyMode === 'listening' ? (
          <>
            <em className="sentence-em">Listening</em>.
          </>
        ) : (
          <>
            <em className="sentence-em">Listening</em>…
          </>
        )}
      </h1>

      <p className="sentence-sub">{subtitle}</p>
    </section>
  );
}
