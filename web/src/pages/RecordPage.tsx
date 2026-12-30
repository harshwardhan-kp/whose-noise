import { useCallback, useEffect, useRef, useState } from 'react';
import { ChunkAssembler } from '../audio/chunk';
import { StreamingResampler } from '../audio/resample';
import { LiveTransport, type TransportState } from '../audio/transport';
import { Label } from '../components/Label';
import type { HealthResponse, Role } from '../types/api';

interface RecordPageProps {
  health: HealthResponse | null;
}

const ROLES: { id: Role; label: string }[] = [
  { id: 'club_a', label: 'club A' },
  { id: 'club_b', label: 'club B' },
  { id: 'home', label: 'home' },
];

const WAVE_BARS = 96;
const REANCHOR_MS = 150;
const REANCHOR_BLOCKS = 45;

/** performance.now() time at which an AudioContext time happened. */
function blockStartPerfMs(ctx: AudioContext, contextTime: number): number {
  const ts =
    typeof ctx.getOutputTimestamp === 'function'
      ? ctx.getOutputTimestamp()
      : null;
  if (ts?.contextTime && ts.performanceTime) {
    return ts.performanceTime + (contextTime - ts.contextTime) * 1000;
  }
  return performance.now() + (contextTime - ctx.currentTime) * 1000;
}

type ConnectionVisualState =
  | 'ready'
  | 'connecting'
  | 'sending'
  | 'reconnecting'
  | 'replaced'
  | 'mic_blocked'
  | 'needs_https'
  | 'no_live_server';

function parseInitialRole(): Role {
  const raw = new URLSearchParams(window.location.search)
    .get('role')
    ?.toLowerCase();
  if (raw === 'club_a' || raw === 'a') return 'club_a';
  if (raw === 'club_b' || raw === 'b') return 'club_b';
  if (raw === 'home') return 'home';
  return 'club_a';
}

function roleDisplayName(role: Role): string {
  if (role === 'club_a') return 'club A';
  if (role === 'club_b') return 'club B';
  return 'home';
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

interface WakeLockSentinelLike {
  released: boolean;
  release: () => Promise<void>;
}

export function RecordPage({ health }: RecordPageProps) {
  const [role, setRole] = useState<Role>(parseInitialRole);
  const [recording, setRecording] = useState(false);
  const [processingWarning, setProcessingWarning] = useState(false);
  const [trackEndedNote, setTrackEndedNote] = useState(false);
  const [transportState, setTransportState] = useState<TransportState | null>(
    null,
  );
  const [micError, setMicError] = useState<'blocked' | 'needs_https' | null>(
    () => (typeof window !== 'undefined' && !window.isSecureContext ? 'needs_https' : null),
  );

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const waveRingRef = useRef<Float32Array>(new Float32Array(WAVE_BARS));
  const waveHeadRef = useRef<number>(0);
  const recordingRef = useRef<boolean>(false);

  const streamRef = useRef<MediaStream | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const resamplerRef = useRef<StreamingResampler | null>(null);
  const assemblerRef = useRef<ChunkAssembler | null>(null);
  const transportRef = useRef<LiveTransport | null>(null);
  const serverOffsetMsRef = useRef<number | null>(null);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const intentionalStopRef = useRef<boolean>(false);

  const isLiveServer = health?.live === true;

  // Sync ?role= query param when idle
  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.set('role', role);
    const nextUrl = `${url.pathname}?${url.searchParams.toString()}`;
    if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
      window.history.replaceState(null, '', nextUrl);
    }
  }, [role]);

  const releaseWakeLock = useCallback(async () => {
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    if (sentinel && !sentinel.released) {
      try {
        await sentinel.release();
      } catch {
        // Ignore wake lock release errors
      }
    }
  }, []);

  const requestWakeLock = useCallback(async () => {
    if (!recordingRef.current) return;
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
    };
    if (!nav.wakeLock?.request) return;
    try {
      const sentinel = await nav.wakeLock.request('screen');
      if (!recordingRef.current) {
        await sentinel.release().catch(() => {});
        return;
      }
      wakeLockRef.current = sentinel;
    } catch {
      // Wake lock unavailable or denied
    }
  }, []);

  const teardownAudio = useCallback(
    (opts: { notifyServer: boolean; keepReplacedState?: boolean }) => {
      intentionalStopRef.current = true;
      recordingRef.current = false;
      setRecording(false);

      if (transportRef.current) {
        const t = transportRef.current;
        transportRef.current = null;
        t.stop(opts.notifyServer);
      }

      if (workletNodeRef.current) {
        try {
          workletNodeRef.current.port.postMessage({ type: 'stop' });
          workletNodeRef.current.port.onmessage = null;
          workletNodeRef.current.disconnect();
        } catch {
          // ignore
        }
        workletNodeRef.current = null;
      }

      if (sourceNodeRef.current) {
        try {
          sourceNodeRef.current.disconnect();
        } catch {
          // ignore
        }
        sourceNodeRef.current = null;
      }

      if (gainNodeRef.current) {
        try {
          gainNodeRef.current.disconnect();
        } catch {
          // ignore
        }
        gainNodeRef.current = null;
      }

      if (trackRef.current) {
        trackRef.current.onended = null;
        trackRef.current = null;
      }

      if (streamRef.current) {
        for (const tr of streamRef.current.getTracks()) {
          tr.stop();
        }
        streamRef.current = null;
      }

      if (audioCtxRef.current) {
        const ctx = audioCtxRef.current;
        audioCtxRef.current = null;
        void ctx.close().catch(() => {});
      }

      resamplerRef.current = null;
      assemblerRef.current = null;
      serverOffsetMsRef.current = null;
      waveRingRef.current.fill(0);

      void releaseWakeLock();

      if (!opts.keepReplacedState) {
        setTransportState(null);
      }
    },
    [releaseWakeLock],
  );

  // Resume AudioContext & reacquire Wake Lock on visibilitychange while recording
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && recordingRef.current) {
        const ctx = audioCtxRef.current;
        if (ctx && ctx.state === 'suspended') {
          void ctx.resume().catch(() => {});
        }
        void requestWakeLock();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [requestWakeLock]);

  // Clean up on unmount
  useEffect(() => {
    return () => {
      teardownAudio({ notifyServer: true });
    };
  }, [teardownAudio]);

  // DPR-aware breathing canvas waveform animation
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;
    const reduceMotion = prefersReducedMotion();

    const draw = (now: number) => {
      const rect = canvas.getBoundingClientRect();
      const cssW = Math.max(1, rect.width);
      const cssH = Math.max(1, rect.height);
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const targetW = Math.round(cssW * dpr);
      const targetH = Math.round(cssH * dpr);

      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);

      const midY = cssH / 2;

      // Centerline
      ctx.strokeStyle = '#BABABA';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(cssW, midY);
      ctx.stroke();

      const ring = waveRingRef.current;
      const head = waveHeadRef.current;
      const isRec = recordingRef.current;
      const breathe = reduceMotion
        ? 1
        : 1 + 0.055 * Math.sin((now / 1000) * 1.9);

      const step = cssW / WAVE_BARS;
      const maxHalf = midY - 5;

      ctx.strokeStyle = '#0D0D0D';
      ctx.lineWidth = Math.max(1.2, Math.min(2.2, step * 0.45));
      ctx.beginPath();

      for (let i = 0; i < WAVE_BARS; i++) {
        const idx = (head + i) % WAVE_BARS;
        const raw = ring[idx] ?? 0;
        let amp: number;
        if (isRec) {
          amp = Math.max(0.03, Math.min(1, raw * breathe));
        } else {
          // Subtle idle breath along centerline
          const idleWave = reduceMotion
            ? 0.02
            : 0.02 + 0.012 * Math.sin(now / 900 + i * 0.14);
          amp = idleWave;
        }
        const x = i * step + step * 0.5;
        const half = amp * maxHalf;
        ctx.moveTo(x, midY - half);
        ctx.lineTo(x, midY + half);
      }
      ctx.stroke();

      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const handleStart = async () => {
    setProcessingWarning(false);
    setTrackEndedNote(false);

    if (!window.isSecureContext) {
      setMicError('needs_https');
      return;
    }

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      setMicError('needs_https');
      return;
    }

    setMicError(null);
    intentionalStopRef.current = false;

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
        },
      });
    } catch (err) {
      if (
        err instanceof DOMException &&
        (err.name === 'SecurityError' || !window.isSecureContext)
      ) {
        setMicError('needs_https');
      } else {
        setMicError('blocked');
      }
      return;
    }

    const track = stream.getAudioTracks()[0] ?? null;
    if (!track) {
      for (const tr of stream.getTracks()) tr.stop();
      setMicError('blocked');
      return;
    }

    const settings = track.getSettings();
    if (
      settings.echoCancellation === true ||
      settings.noiseSuppression === true ||
      settings.autoGainControl === true
    ) {
      setProcessingWarning(true);
    }

    streamRef.current = stream;
    trackRef.current = track;

    track.onended = () => {
      if (!intentionalStopRef.current) {
        setTrackEndedNote(true);
        teardownAudio({ notifyServer: true });
      }
    };

    const AudioCtxCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    const ctx = new AudioCtxCtor();
    audioCtxRef.current = ctx;

    try {
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      await ctx.audioWorklet.addModule('/audio-capture-processor.js');
    } catch {
      teardownAudio({ notifyServer: false });
      setMicError('blocked');
      return;
    }

    // Abort if stopped while awaiting addModule
    if (audioCtxRef.current !== ctx) {
      return;
    }

    const resampler = new StreamingResampler({ inputRate: ctx.sampleRate });
    const assembler = new ChunkAssembler();
    resamplerRef.current = resampler;
    assemblerRef.current = assembler;
    serverOffsetMsRef.current = null;

    const source = ctx.createMediaStreamSource(stream);
    const worklet = new AudioWorkletNode(ctx, 'audio-capture-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    const zeroGain = ctx.createGain();
    zeroGain.gain.value = 0;

    source.connect(worklet);
    worklet.connect(zeroGain);
    zeroGain.connect(ctx.destination);

    sourceNodeRef.current = source;
    workletNodeRef.current = worklet;
    gainNodeRef.current = zeroGain;

    const sendToLiveServer = health?.live === true;
    let transport: LiveTransport | null = null;

    if (sendToLiveServer) {
      setTransportState('connecting');
      transport = new LiveTransport(role, {
        onStateChange: (next) => {
          setTransportState(next);
        },
        onClockOffset: (est) => {
          serverOffsetMsRef.current = est.offsetMs;
        },
        onReplaced: () => {
          setTransportState('replaced');
          teardownAudio({ notifyServer: false, keepReplacedState: true });
        },
      });
      transportRef.current = transport;
      transport.start();
    } else {
      setTransportState(null);
    }

    let apartBlocks = 0;
    worklet.port.onmessage = (
      event: MessageEvent<{ samples: Float32Array; contextTime: number }>,
    ) => {
      if (!recordingRef.current) return;
      const { samples, contextTime } = event.data;
      if (!samples || samples.length === 0) return;

      // Update live waveform ring buffer from real microphone samples
      let sumSq = 0;
      let peak = 0;
      for (let i = 0; i < samples.length; i++) {
        const v = samples[i]!;
        sumSq += v * v;
        const abs = Math.abs(v);
        if (abs > peak) peak = abs;
      }
      const rmsVal = Math.sqrt(sumSq / samples.length);
      const visualAmp = Math.min(1, Math.pow(Math.max(rmsVal * 3.2, peak * 0.9), 0.72));
      waveRingRef.current[waveHeadRef.current] = visualAmp;
      waveHeadRef.current = (waveHeadRef.current + 1) % WAVE_BARS;

      // Hosted site (health.live === false): preview only, never send audio
      if (!sendToLiveServer || !transport) {
        return;
      }

      const offsetMs = serverOffsetMsRef.current;
      if (offsetMs === null) {
        // Wait until clock sync completes before anchoring sample 0
        return;
      }

      const blockServerMs =
        blockStartPerfMs(ctx, contextTime) +
        offsetMs -
        resampler.latencySeconds * 1000;

      // The audio clock stops while a phone is locked. When counted time and real
      // time stay apart for about half a second of blocks, start a new anchor.
      const expectedMs = assembler.nextSampleServerMs;
      if (expectedMs !== null) {
        const apart = Math.abs(blockServerMs - expectedMs) > REANCHOR_MS;
        apartBlocks = apart ? apartBlocks + 1 : 0;
        if (apartBlocks >= REANCHOR_BLOCKS) {
          assembler.dropAnchor();
          apartBlocks = 0;
        }
      }

      if (!assembler.hasAnchor) {
        resampler.reset();
        assembler.setStartServerMs(blockServerMs);
      }

      const resampled = resampler.process(samples);
      if (resampled.length > 0) {
        const chunks = assembler.push(resampled);
        for (const chunk of chunks) {
          transport.enqueue(chunk.buffer);
        }
      }
    };

    recordingRef.current = true;
    setRecording(true);
    void requestWakeLock();
  };

  const handleToggle = () => {
    if (recording) {
      teardownAudio({ notifyServer: isLiveServer });
    } else {
      void handleStart();
    }
  };

  // Determine always-visible connection state word + square
  let connState: ConnectionVisualState;
  let connLabel: string;

  if (micError === 'needs_https') {
    connState = 'needs_https';
    connLabel = 'needs https';
  } else if (micError === 'blocked') {
    connState = 'mic_blocked';
    connLabel = 'microphone blocked';
  } else if (health !== null && !health.live) {
    connState = 'no_live_server';
    connLabel = 'no live server here';
  } else if (transportState === 'replaced') {
    connState = 'replaced';
    connLabel = 'replaced by another phone';
  } else if (recording && transportState === 'connected') {
    connState = 'sending';
    connLabel = `sending as ${roleDisplayName(role)}`;
  } else if (recording && transportState === 'reconnecting') {
    connState = 'reconnecting';
    connLabel = 'reconnecting';
  } else if (recording && transportState === 'connecting') {
    connState = 'connecting';
    connLabel = 'connecting';
  } else {
    connState = 'ready';
    connLabel = 'ready';
  }

  return (
    <div className="page-enter record-page">
      <div className="record-status" role="status" aria-live="polite">
        <span
          className={`state-square state-square--${connState}`}
          aria-hidden="true"
        />
        <span className="record-status-text">{connLabel}</span>
      </div>

      {health !== null && !health.live && (
        <p className="record-notice">
          Nothing leaves this phone. Live mode runs from a laptop, see the README.
        </p>
      )}

      <fieldset className="control-fieldset record-roles" disabled={recording}>
        <legend className="control-legend">This phone is at</legend>
        <div
          className="record-role-row"
          role="radiogroup"
          aria-label="Phone role"
        >
          {ROLES.map((item) => (
            <label
              key={item.id}
              className={`record-role-option${
                recording ? ' record-role-option--locked' : ''
              }`}
            >
              <input
                type="radio"
                name="record-role"
                value={item.id}
                className="scene-radio"
                checked={role === item.id}
                disabled={recording}
                onChange={() => setRole(item.id)}
              />
              <span className="scene-indicator" aria-hidden="true" />
              <span className="scene-text">{item.label}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="record-trigger-wrap">
        <button
          type="button"
          className={`record-btn${recording ? ' record-btn--active' : ''}`}
          aria-pressed={recording}
          onClick={handleToggle}
        >
          <span className="record-btn-title">
            {recording ? 'Stop' : 'Start'}
          </span>
          <span className="record-btn-sub">
            {recording
              ? isLiveServer
                ? roleDisplayName(role)
                : 'preview'
              : roleDisplayName(role)}
          </span>
        </button>
      </div>

      <section className="record-wave-section" aria-label="Live microphone waveform">
        <Label>{recording ? 'microphone' : 'microphone idle'}</Label>
        <canvas
          ref={canvasRef}
          className="record-wave-canvas"
          role="img"
          aria-label="Live microphone waveform"
        />
      </section>

      {processingWarning && (
        <p className="record-warning" role="alert">
          <Label tone="ink">warning</Label> this phone keeps noise suppression on
        </p>
      )}

      {trackEndedNote && (
        <p className="record-warning" role="alert">
          <Label tone="ink">warning</Label> microphone track ended — tap Start to resume
        </p>
      )}
    </div>
  );
}
