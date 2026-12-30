/**
 * Renders a 1080x1350 editorial PNG snapshot of the /club screen
 * using the exact antimattr palette and loaded web fonts, then saves it
 * via navigator.share (on phones when supported) or a Blob download link.
 */
import type { SplitResult, Verdict } from '../types/api';

export type ClubId = 'a' | 'b';

/** From this share on, a club that is not the main source still hears "partly you". */
const PARTLY_SHARE = 0.2;

export interface ClubVerdictCopy {
  before: string;
  em: string;
  after: string;
  accent: boolean;
  plain: string;
}

export function getClubVerdictCopy(
  result: SplitResult,
  club: ClubId,
): ClubVerdictCopy {
  const verdict: Verdict = result.verdict;
  const myKey = club === 'a' ? 'club_a' : 'club_b';
  const mine = result.sources[myKey];

  if (mine.has_ref === false) {
    return {
      before: 'No phone at ',
      em: 'this',
      after: ' club.',
      accent: false,
      plain: 'No phone at this club.',
    };
  }

  if (verdict === myKey) {
    return {
      before: "Yes, it's ",
      em: 'you',
      after: '.',
      accent: true,
      plain: "Yes, it's you.",
    };
  }
  if (verdict === 'both') {
    return {
      before: "It's ",
      em: 'both',
      after: ' of you.',
      accent: true,
      plain: "It's both of you.",
    };
  }
  if (verdict === 'cant_tell') {
    return {
      before: 'We ',
      em: "can't",
      after: ' tell.',
      accent: false,
      plain: "We can't tell.",
    };
  }
  if (verdict === 'quiet') {
    return {
      before: "It's ",
      em: 'quiet',
      after: '.',
      accent: false,
      plain: "It's quiet.",
    };
  }
  if ((mine.share ?? 0) >= PARTLY_SHARE) {
    return {
      before: "It's ",
      em: 'partly',
      after: ' you.',
      accent: false,
      plain: "It's partly you.",
    };
  }
  // Other club or other ambient source
  return {
    before: "No, it's ",
    em: 'not',
    after: ' you.',
    accent: false,
    plain: "No, it's not you.",
  };
}

export interface RecordSnapshot {
  club: ClubId;
  result: SplitResult;
  capturedAtMs: number;
  isLive: boolean;
}

const PAPER = '#EEEEEE';
const INK = '#0D0D0D';
const FILL = '#E2E2E2';
const LINE = '#BABABA';
const GREY = '#5E5E5E';
const ACCENT = '#E10909';

const CARD_W = 1080;
const CARD_H = 1350;
const MARGIN = 84;

const FOOTER_TEXT =
  'Practice prototype. Estimated levels from uncalibrated phones, not a legal measurement.';

function formatTimeWithZone(ms: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZoneName: 'short',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

interface TextRun {
  text: string;
  font: string;
  color: string;
}

function drawWrappedRuns(
  ctx: CanvasRenderingContext2D,
  runs: TextRun[],
  x: number,
  startY: number,
  maxWidth: number,
  lineHeight: number,
): number {
  // Tokenize runs into words + trailing spaces while keeping styling
  const tokens: { text: string; font: string; color: string }[] = [];
  for (const run of runs) {
    const parts = run.text.match(/\S+\s*|\s+/g) ?? [];
    for (const p of parts) {
      tokens.push({ text: p, font: run.font, color: run.color });
    }
  }

  let cursorX = x;
  let cursorY = startY;

  for (const tok of tokens) {
    ctx.font = tok.font;
    const width = ctx.measureText(tok.text).width;
    const trimmedWidth = ctx.measureText(tok.text.trimEnd()).width;

    if (cursorX > x && cursorX + trimmedWidth > x + maxWidth) {
      cursorX = x;
      cursorY += lineHeight;
    }

    ctx.fillStyle = tok.color;
    ctx.fillText(tok.text, cursorX, cursorY);
    cursorX += width;
  }

  return cursorY + lineHeight;
}

function drawWrappedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  startY: number,
  maxWidth: number,
  lineHeight: number,
): number {
  const words = text.split(/\s+/);
  let line = '';
  let y = startY;

  for (let i = 0; i < words.length; i++) {
    const candidate = line ? `${line} ${words[i]}` : words[i]!;
    if (ctx.measureText(candidate).width > maxWidth && line) {
      ctx.fillText(line, x, y);
      line = words[i]!;
      y += lineHeight;
    } else {
      line = candidate;
    }
  }
  if (line) {
    ctx.fillText(line, x, y);
    y += lineHeight;
  }
  return y;
}

async function ensureFontsReady(): Promise<void> {
  if (!('fonts' in document)) return;
  try {
    await Promise.allSettled([
      document.fonts.load('400 132px "Instrument Serif"'),
      document.fonts.load('italic 400 132px "Instrument Serif"'),
      document.fonts.load('400 32px "Schibsted Grotesk"'),
      document.fonts.load('500 32px "Schibsted Grotesk"'),
      document.fonts.load('400 24px "Geist Mono"'),
      document.fonts.load('500 24px "Geist Mono"'),
    ]);
    await document.fonts.ready;
  } catch {
    // Proceed with fallback fonts if browser rejects font load
  }
}

export async function renderRecordCardPng(
  snapshot: RecordSnapshot,
): Promise<Blob> {
  await ensureFontsReady();

  const canvas = document.createElement('canvas');
  canvas.width = CARD_W;
  canvas.height = CARD_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize 2D canvas context');
  }

  const contentW = CARD_W - MARGIN * 2;
  const clubLabel = snapshot.club === 'a' ? 'Club A' : 'Club B';
  const sourceLine = snapshot.isLive ? 'live phones' : '[demo, generated audio]';
  const verdictCopy = getClubVerdictCopy(snapshot.result, snapshot.club);
  const clubSource =
    snapshot.club === 'a'
      ? snapshot.result.sources.club_a
      : snapshot.result.sources.club_b;

  // Background paper
  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  ctx.textBaseline = 'alphabetic';

  // Header bar
  ctx.font = '400 40px "Instrument Serif", Georgia, serif';
  ctx.fillStyle = INK;
  ctx.fillText('Whose noise', MARGIN, 118);

  ctx.font = '400 22px "Geist Mono", ui-monospace, monospace';
  ctx.fillStyle = GREY;
  const headerRightW = ctx.measureText(sourceLine).width;
  ctx.fillText(sourceLine, CARD_W - MARGIN - headerRightW, 114);

  // Header rule
  ctx.fillStyle = LINE;
  ctx.fillRect(MARGIN, 146, contentW, 2);

  // Club eyebrow
  ctx.font = '500 24px "Geist Mono", ui-monospace, monospace';
  ctx.fillStyle = INK;
  ctx.fillText(`[${clubLabel.toLowerCase()}]`, MARGIN, 232);

  // Verdict headline
  const serifNormal = '400 138px "Instrument Serif", Georgia, serif';
  const serifItalic = 'italic 400 138px "Instrument Serif", Georgia, serif';
  const afterHeadlineY = drawWrappedRuns(
    ctx,
    [
      { text: verdictCopy.before, font: serifNormal, color: INK },
      {
        text: verdictCopy.em,
        font: serifItalic,
        color: verdictCopy.accent ? ACCENT : INK,
      },
      { text: verdictCopy.after, font: serifNormal, color: INK },
    ],
    MARGIN,
    380,
    contentW,
    136,
  );

  // Primary measurement block
  const metricTopY = Math.max(afterHeadlineY + 72, 620);
  ctx.fillStyle = LINE;
  ctx.fillRect(MARGIN, metricTopY - 46, contentW, 2);

  if (snapshot.result.verdict === 'cant_tell') {
    const explanation =
      snapshot.result.reason ??
      'Both clubs sound too similar to separate at the home.';
    ctx.font = '400 44px "Schibsted Grotesk", sans-serif';
    ctx.fillStyle = INK;
    const afterExpY = drawWrappedText(
      ctx,
      explanation,
      MARGIN,
      metricTopY + 42,
      contentW,
      58,
    );

    if (snapshot.result.clubs_together.db !== null) {
      ctx.font = '400 28px "Schibsted Grotesk", sans-serif';
      ctx.fillStyle = GREY;
      const pct = Math.round(
        Math.max(0, Math.min(1, snapshot.result.clubs_together.share)) * 100,
      );
      ctx.fillText(
        `Club A or B together: est. ${Math.round(snapshot.result.clubs_together.db)} dB (${pct}% of sound energy)`,
        MARGIN,
        afterExpY + 20,
      );
    }
  } else if (clubSource.heard && clubSource.db !== null) {
    const estLevelText = `est. ${Math.round(clubSource.db)} dB`;
    const sharePct = Math.round(
      Math.max(0, Math.min(1, clubSource.share ?? 0)) * 100,
    );
    const shareLine = `${sharePct}% of the sound energy at the home`;

    ctx.font = '400 108px "Instrument Serif", Georgia, serif';
    ctx.fillStyle = INK;
    ctx.fillText(estLevelText, MARGIN, metricTopY + 94);

    ctx.font = '500 32px "Schibsted Grotesk", sans-serif';
    ctx.fillStyle = GREY;
    ctx.fillText(shareLine, MARGIN, metricTopY + 156);

    // Visual share bar matching the web UI
    const barY = metricTopY + 204;
    const barH = 26;
    ctx.fillStyle = FILL;
    ctx.fillRect(MARGIN, barY, contentW, barH);

    const fillW = Math.round(
      contentW * Math.max(0, Math.min(1, clubSource.share ?? 0)),
    );
    ctx.fillStyle = verdictCopy.accent ? ACCENT : '#141414';
    ctx.fillRect(MARGIN, barY, fillW, barH);
  } else {
    ctx.font = '400 72px "Instrument Serif", Georgia, serif';
    ctx.fillStyle = INK;
    ctx.fillText('not heard at the home', MARGIN, metricTopY + 76);

    ctx.font = '400 28px "Schibsted Grotesk", sans-serif';
    ctx.fillStyle = GREY;
    ctx.fillText(
      `0% of the sound energy at the home`,
      MARGIN,
      metricTopY + 132,
    );
  }

  // Metadata section (time with timezone + source)
  const metaY = 1044;
  ctx.fillStyle = LINE;
  ctx.fillRect(MARGIN, metaY, contentW, 2);

  ctx.font = '400 22px "Geist Mono", ui-monospace, monospace';
  ctx.fillStyle = GREY;
  ctx.fillText('[time]', MARGIN, metaY + 50);
  ctx.fillStyle = INK;
  ctx.fillText(formatTimeWithZone(snapshot.capturedAtMs), MARGIN + 156, metaY + 50);

  ctx.fillStyle = GREY;
  ctx.fillText('[source]', MARGIN, metaY + 92);
  ctx.fillStyle = INK;
  ctx.fillText(sourceLine, MARGIN + 156, metaY + 92);

  ctx.fillStyle = GREY;
  ctx.fillText('[club]', MARGIN, metaY + 134);
  ctx.fillStyle = INK;
  ctx.fillText(clubLabel, MARGIN + 156, metaY + 134);

  // Footer rule & disclaimer
  const footerRuleY = 1216;
  ctx.fillStyle = LINE;
  ctx.fillRect(MARGIN, footerRuleY, contentW, 2);

  ctx.font = '400 22px "Schibsted Grotesk", sans-serif';
  ctx.fillStyle = GREY;
  drawWrappedText(ctx, FOOTER_TEXT, MARGIN, footerRuleY + 42, contentW, 32);

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('Failed to export PNG'));
        }
      },
      'image/png',
    );
  });
}

function isLikelyMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    navigator.maxTouchPoints > 1
  );
}

function buildFilename(snapshot: RecordSnapshot): string {
  const d = new Date(snapshot.capturedAtMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `whose-noise-club-${snapshot.club}-${stamp}.png`;
}

export async function saveRecordCard(snapshot: RecordSnapshot): Promise<void> {
  const blob = await renderRecordCardPng(snapshot);
  const filename = buildFilename(snapshot);

  if (
    isLikelyMobileDevice() &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function'
  ) {
    const file = new File([blob], filename, { type: 'image/png' });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({
          files: [file],
          title: `Whose noise — Club ${snapshot.club.toUpperCase()}`,
        });
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          // User cancelled share sheet — do nothing
          return;
        }
        // Fall through to Blob download on other share errors
      }
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
