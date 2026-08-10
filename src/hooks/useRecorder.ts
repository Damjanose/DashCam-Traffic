import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';

import {
  LoopcamRecorder,
  maxClipsFor,
  resolveQuality,
  type BufferStatus,
  type CameraCapabilities,
  type RecorderConfig,
  type SavedClip,
} from '../../modules/loopcam-recorder';

/**
 * A native status plus the wall-clock instant it arrived. The timestamp is what
 * lets the readouts be extrapolated between events without guessing how stale
 * the numbers are.
 */
type Snapshot = { status: BufferStatus; at: number };

const snapshotOf = (status: BufferStatus): Snapshot => ({ status, at: Date.now() });

/** How often the extrapolated readouts re-render. */
const TICK_MS = 250;

/** How long the save confirmation stays up before it clears itself. */
const SAVED_TOAST_MS = 2000;

/**
 * How far the clock may disagree with native before it re-syncs instead of
 * riding its own anchor. Wide enough to ignore event-delivery lag, tight enough
 * that a restarted session is picked up within a clip.
 */
const ANCHOR_DRIFT_MS = 2000;

/**
 * Single source of truth for the UI's view of the engine.
 *
 * The native side owns the state machine; this hook only mirrors what it emits,
 * so the buttons can never disagree with what is actually on disk.
 */
export function useRecorder({ preview = true }: { preview?: boolean } = {}) {
  /**
   * Whether anything on screen is showing the extrapolated readouts.
   *
   * Set by the caller rather than read from anywhere here: the recorder screen
   * blacks itself out after a spell without a tap, and only it knows that.
   * State rather than an argument because the screen learns it *from*
   * `isRecording`, which comes out of this hook — passing it in as a parameter
   * would need the two to be evaluated in an order neither can give the other.
   *
   * Defaults to visible, so a caller that never sets it behaves as before.
   */
  const [readoutsVisible, setReadoutsVisible] = useState(true);
  // Seeded from native, never from the defaults: the engine outlives this hook
  // (App.tsx unmounts the recorder screen to browse saved clips) and only emits
  // at clip boundaries, so starting from a hardcoded idle status would show
  // Standby, an armed Play button and a 00:00 clock over a live recording until
  // the next boundary landed.
  const [config, setConfig] = useState<RecorderConfig>(() => LoopcamRecorder.getConfig());
  // Hardware, so it cannot change while the app is running. Read once.
  const [capabilities] = useState<CameraCapabilities>(() => LoopcamRecorder.getCapabilities());
  const [snapshot, setSnapshot] = useState<Snapshot>(() =>
    snapshotOf(LoopcamRecorder.getStatus()),
  );
  const status = snapshot.status;
  const setStatus = useCallback((next: BufferStatus) => setSnapshot(snapshotOf(next)), []);
  const [lastSaved, setLastSaved] = useState<SavedClip | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const subscriptions = [
      LoopcamRecorder.addListener('onStateChange', setStatus),
      LoopcamRecorder.addListener('onClipFinished', setStatus),
      LoopcamRecorder.addListener('onSaved', setLastSaved),
      LoopcamRecorder.addListener('onError', ({ message }) => setError(message)),
      // The sweep has already deleted by the time this lands (§7.2), so this is
      // a notice, not a prompt — but it has to be said, or clips disappear with
      // no explanation.
      LoopcamRecorder.addListener('onStorageWarning', ({ deletedClipIds, lowSpaceWarning }) => {
        if (deletedClipIds.length > 0) {
          const plural = deletedClipIds.length === 1 ? '' : 's';
          setStorageWarning(
            `Storage full — removed ${deletedClipIds.length} old clip${plural}. Lock a clip to keep it.`,
          );
        } else if (lowSpaceWarning) {
          setStorageWarning('Running low on storage.');
        }
      }),
    ];
    return () => subscriptions.forEach((subscription) => subscription.remove());
  }, [setStatus]);

  /**
   * The save confirmation is an acknowledgement, not a state: once it has been
   * seen there is nothing to act on, and a banner that stays put over the feed
   * only hides road. Errors and storage notices deliberately do not expire.
   *
   * Keyed on the clip, so a second save restarts the window rather than
   * inheriting the first one's remaining time.
   */
  useEffect(() => {
    if (!lastSaved) return;
    const id = setTimeout(() => setLastSaved(null), SAVED_TOAST_MS);
    return () => clearTimeout(id);
  }, [lastSaved]);

  const run = useCallback(async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, []);

  const play = useCallback(
    () =>
      run(async () => {
        if (!(await LoopcamRecorder.requestPermissions())) {
          throw new Error('Camera and microphone access are required to record.');
        }
        await LoopcamRecorder.configure(config);
        setStatus(await LoopcamRecorder.start());
      }),
    [config, run],
  );

  const stop = useCallback(
    () => run(async () => setStatus(await LoopcamRecorder.stop())),
    [run],
  );

  /** Save never stops the loop — the UI stays in the recording state (§2.3). */
  const save = useCallback(
    () => run(async () => setLastSaved(await LoopcamRecorder.save())),
    [run],
  );

  const applyConfig = useCallback(
    (patch: Partial<RecorderConfig>) => {
      const merged = { ...config, ...patch };
      // Switching to a mode that cannot reach the selected tier clamps down
      // rather than failing: no device runs both cameras at 4K, and a mode
      // change should cost quality at worst, never the ability to record.
      const next: RecorderConfig = {
        ...merged,
        quality: resolveQuality(merged.quality, merged.cameraMode, capabilities),
      };
      setConfig(next);
      // Capacity only — the buffer's age is unchanged, so the arrival timestamp
      // must survive or the extrapolated readouts would jump back.
      setSnapshot((current) => ({
        ...current,
        status: { ...current.status, maxClips: maxClipsFor(next) },
      }));
      void LoopcamRecorder.configure(next);
    },
    [capabilities, config],
  );

  const isRecording = status.state === 'recording' || status.state === 'saving';

  /**
   * Standby preview.
   *
   * Without it the viewfinder is a black rectangle until Play is pressed — the
   * camera is only bound as part of starting the buffer, so "is this thing even
   * pointed at the road?" is unanswerable at exactly the moment the phone is
   * being seated in its bracket.
   *
   * Armed only when permission is already held: opening a screen is not a
   * reason to raise a system dialog. Whoever has not granted it yet gets asked
   * by Play, which is where the ask is actually motivated.
   *
   * Re-armed when recording ends, because stopping unbinds the session's camera
   * and takes the picture down with it. And dropped when the screen goes away,
   * so browsing the gallery does not hold the camera open for a view that is no
   * longer mounted — while a *recording* session, which outlives this screen by
   * design (§3.1), is left strictly alone.
   *
   * Screens that only read the config — Settings — pass `preview: false`. They
   * are the same hook because they need the same config and the same
   * `isRecording`, but a settings screen holding the camera open is battery
   * spent on a picture nobody can see.
   */
  useEffect(() => {
    if (!preview || isRecording || !LoopcamRecorder.hasPermissions()) return;
    void LoopcamRecorder.startPreview();
    return () => {
      void LoopcamRecorder.stopPreview();
    };
  }, [isRecording, preview]);

  /**
   * Native only emits on real events — a clip boundary, a state change — which
   * is every `clipDurationSec` seconds. Rendering `status` alone therefore
   * leaves the clock reading 00:00 for the first ten seconds of a drive, which
   * makes a running recorder look broken. So the readouts are extrapolated from
   * the last snapshot, re-rendered on a ticker.
   *
   * Sub-second so the seconds digit flips within a quarter second of the truth;
   * a 1 s interval drifts and visibly skips a second every so often.
   */
  const [now, setNow] = useState(() => Date.now());

  /**
   * Whether the readouts are worth re-computing at all.
   *
   * The rate above is only worth paying for while a human is looking. The
   * buffer is native's and keeps running regardless — this gates the *display*,
   * nothing else — so backgrounded, or blacked out by driving mode, the ticker
   * stops entirely and one render on return catches the clock up. Over a
   * two-hour drive that is some twenty-eight thousand renders nobody sees.
   *
   * Safe only because the clock is anchored to the instant Play was pressed
   * rather than accumulated tick by tick (see [anchorRef]): a paused ticker
   * loses no time, it just stops asking what the time is.
   */
  const [appActive, setAppActive] = useState(
    // Anything that is not positively backgrounded counts as visible *at
    // mount*, where the platform may still be reporting `unknown` — starting
    // from a strict `=== 'active'` there leaves the clock frozen at 00:00 until
    // the first AppState change happens to arrive, which on a cold start into a
    // running session may be minutes. Real transitions below are strict; only
    // the initial guess is lenient.
    () => AppState.currentState !== 'background' && AppState.currentState !== 'inactive',
  );
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      const active = next === 'active';
      setAppActive(active);
      // Immediately, rather than waiting up to a tick: returning to the app and
      // finding a stale clock is exactly the "is this thing recording?" doubt
      // the readouts exist to answer.
      if (active) setNow(Date.now());
    });
    return () => subscription.remove();
  }, []);

  const readoutsLive = isRecording && appActive && readoutsVisible;
  useEffect(() => {
    if (!readoutsLive) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
    // Deliberately not keyed on `status`: re-basing the ticker on every event
    // is what used to make the clock lurch forward and then fall back.
  }, [readoutsLive]);

  /**
   * The clock runs off the instant Play was pressed, reconstructed once from a
   * snapshot, rather than off each event's `elapsedSec`. Native measures that
   * from the same wall clock, so every event agrees with the anchor to within
   * its delivery lag — but re-reading it each time would feed those tens of
   * milliseconds of jitter straight into a display that rounds to seconds, and
   * the clock would step backwards across a boundary. Anchoring makes it
   * monotonic; a disagreement past `ANCHOR_DRIFT_MS` is a real restart rather
   * than lag, and re-anchors.
   */
  const anchorRef = useRef<number | null>(null);
  const reportedAnchor = snapshot.at - status.elapsedSec * 1000;
  if (!isRecording) {
    anchorRef.current = null;
  } else if (
    anchorRef.current === null ||
    Math.abs(anchorRef.current - reportedAnchor) > ANCHOR_DRIFT_MS
  ) {
    anchorRef.current = reportedAnchor;
  }
  const anchor = anchorRef.current;

  const liveStatus = useMemo<BufferStatus>(() => {
    if (!isRecording || anchor === null) return status;
    // Age of the numbers in hand. Clamped: a snapshot can land a hair after the
    // last tick, and negative growth would read as the buffer shrinking.
    const since = Math.max(0, (now - snapshot.at) / 1000);
    return {
      ...status,
      elapsedSec: Math.max(status.elapsedSec, (now - anchor) / 1000),
      // Footage Save would keep also includes the clip being written right now.
      bufferedSec: Math.min(status.bufferedSec + since, config.bufferDurationSec),
    };
  }, [anchor, config.bufferDurationSec, isRecording, now, snapshot.at, status]);
  // Time, not clip count: the meter answers "how much footage would Save keep",
  // and counting clips makes it jump a whole segment at a time.
  const bufferFill = useMemo(
    () =>
      config.bufferDurationSec === 0
        ? 0
        : Math.min(1, liveStatus.bufferedSec / config.bufferDurationSec),
    [config.bufferDurationSec, liveStatus.bufferedSec],
  );

  return {
    config,
    capabilities,
    applyConfig,
    status: liveStatus,
    isRecording,
    bufferFill,
    lastSaved,
    error,
    storageWarning,
    dismissStorageWarning: useCallback(() => setStorageWarning(null), []),
    busy,
    play,
    stop,
    save,
    setReadoutsVisible,
  };
}
