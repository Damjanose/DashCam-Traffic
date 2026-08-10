/**
 * Shared types for the LoopCam rolling-buffer recorder.
 *
 * See docs/LoopCam_Development_Plan.pdf §2 (recording & buffer logic) and §4
 * (technology stack). Everything here is platform-agnostic: the Android
 * (CameraX) and iOS (AVFoundation) engines both speak this vocabulary.
 */

/** §2.3 state machine. */
export type RecorderState = 'idle' | 'recording' | 'saving' | 'stopping';

export type VideoQuality = '360p' | '480p' | '720p' | '1080p' | '4k';

/**
 * Which camera(s) feed the buffer.
 *
 * `both` is a *composite*, not two files: the front camera is burned into the
 * top-right of the back camera's frame at capture, so a saved clip is exactly
 * what the viewfinder showed. Hardware-gated — see {@link CameraCapabilities}.
 */
export type CameraMode = 'back' | 'front' | 'both';

/**
 * Unit for the burned-in speed.
 *
 * A display preference only. The sidecar is always SI regardless: a sidecar is
 * data, and baking a preference into stored evidence produces a file that can
 * be misread later.
 */
export type SpeedUnit = 'kmh' | 'mph';

/**
 * Why the burned-in speed may be reading `--`, for Settings to explain.
 *
 * `coarseOnly` is the one worth surfacing: Android 12+ lets the user grant
 * approximate location, and an approximate fix carries no usable speed at all,
 * so the stamp stays blank for the whole session with nothing else to show for
 * it.
 */
export type LocationStatus = 'ok' | 'noFix' | 'coarseOnly' | 'denied' | 'disabled';

/**
 * How hot the device is, normalised across the two platforms.
 *
 * A dashcam occupies the worst thermal position a phone ever does: stuck to
 * glass, in sun, no airflow, usually charging. `serious` maps to Android's
 * `THERMAL_STATUS_SEVERE` and iOS's `.serious` — the OS is already throttling
 * by then. `critical` is one step from the system shutting the camera down
 * itself, with no warning, in the middle of a drive.
 */
export type ThermalLevel = 'nominal' | 'fair' | 'serious' | 'critical';

/**
 * What this particular device can do, probed once at startup.
 *
 * Settings renders from this rather than offering every mode and discovering
 * at Play that the hardware refuses: on a dash mount a toast is never read, and
 * a recorder that silently records something other than what was asked for is
 * worse than one that never offered.
 */
export interface CameraCapabilities {
  /** Modes this device can actually run. Always contains `back`. */
  modes: CameraMode[];
  /** Selectable tiers per mode. `4k` never appears under `both`. */
  qualities: Record<CameraMode, VideoQuality[]>;
}

/**
 * The two independent settings from §2.1. Everything downstream — how many
 * clips are kept, when the oldest is evicted, how big a saved file is — is
 * derived from these, so the same engine covers a 30 s buffer and a 10 min one
 * with no code change.
 */
export interface RecorderConfig {
  /** Length of each individual segment. Typical range 5–30 s. */
  clipDurationSec: number;
  /** Total footage retained before Save. Typical range 30 s – 15 min. */
  bufferDurationSec: number;
  quality: VideoQuality;
  /**
   * Which camera(s) record. Applied when the session is next built — changing
   * it mid-recording would mean rebinding the capture session, which drops the
   * clip in flight and puts a seam in the buffer.
   */
  cameraMode: CameraMode;
  /** Record an audio track alongside video. */
  audioEnabled: boolean;
  /**
   * Read GPS while recording: burn the speed into the frame beside the clock,
   * and write a GPS/speed/timestamp sidecar next to each saved clip (§7.1).
   *
   * One switch for both, and for the permission prompt behind them. Off means
   * the location client is never started and the plate is the clock alone —
   * not a clock with a blank speed slot.
   */
  locationTaggingEnabled: boolean;
  /**
   * Unit for the burned-in speed. Applies to the next frame drawn — unlike
   * {@link cameraMode} it needs no session rebuild, so it can be changed
   * mid-recording.
   */
  speedUnit: SpeedUnit;
  /** Accelerometer spike triggers an automatic Save (§8). */
  impactDetectionEnabled: boolean;
  /** Auto-save the buffer and stop below this battery level (§6). 0 disables. */
  autoStopBatteryPercent: number;
  /**
   * Black the driving screen out after this many seconds without a tap while
   * recording. 0 keeps the viewfinder lit for the whole drive.
   *
   * The display draws more than the camera, the encoder and the receiver
   * together, so this is the single largest lever the user has over how hot the
   * phone gets — which is why "never" is offered but is not the default.
   */
  screenDimAfterSec: number;
  /**
   * Step the recording quality down by itself when the device gets hot.
   *
   * Off, the recorder holds the chosen tier until the OS takes the camera away
   * — which it does at `critical`, without asking and without a warning the
   * driver will see. On, a hot phone costs resolution instead of the session.
   * The stepped-down tier is never persisted: it answers a condition, not a
   * preference, and the next drive starts at whatever was actually chosen.
   */
  thermalAutoDegrade: boolean;
}

/** Live view of the ring buffer, pushed to JS on every clip boundary. */
export interface BufferStatus {
  state: RecorderState;
  /** Clips currently held on disk. */
  clipCount: number;
  /** Capacity: ceil(bufferDurationSec / clipDurationSec). */
  maxClips: number;
  /** Footage currently recoverable by pressing Save. */
  bufferedSec: number;
  /** Bytes occupied by the temp buffer. */
  bufferedBytes: number;
  /** Seconds since Play was pressed. */
  elapsedSec: number;
}

/** A clip committed to permanent storage by Save (§7.1). */
export interface SavedClip {
  id: string;
  uri: string;
  /** Sidecar JSON with GPS/speed/timestamp, when location tagging is on. */
  metadataUri: string | null;
  createdAtMs: number;
  durationSec: number;
  sizeBytes: number;
  /** Protected clips are exempt from the storage-budget auto-delete (§7.2). */
  protected: boolean;
  /**
   * What caused this save. Anything but `manual` happened without the driver
   * pressing anything, so the gallery has to be able to say which.
   */
  trigger: 'manual' | 'impact' | 'lowBattery' | 'thermal';
}

export interface StorageStatus {
  freeBytes: number;
  savedBytes: number;
  savedClipCount: number;
  /** True once free space drops under the warning threshold (§7.2, ~1 GB). */
  lowSpaceWarning: boolean;
}

export type RecorderErrorCode =
  | 'permissionDenied'
  | 'cameraUnavailable'
  | 'storageFull'
  | 'mergeFailed'
  | 'serviceKilled'
  | 'unknown';

/** Events the native engine emits back to JS (§3, "Event emitter back to JS"). */
export type LoopcamRecorderEvents = {
  onStateChange: (payload: BufferStatus) => void;
  onClipFinished: (payload: BufferStatus) => void;
  onSaved: (payload: SavedClip) => void;
  /**
   * Fired after a save when the budget sweep removed clips (§7.2) or free space
   * fell under the warning threshold. `deletedClipIds` is what the gallery has
   * to drop — the files are already gone by the time this arrives.
   */
  onStorageWarning: (payload: StorageStatus & { deletedClipIds: string[] }) => void;
  onError: (payload: { code: RecorderErrorCode; message: string }) => void;
  /**
   * Fired when the device's thermal state changes, and once on Play.
   *
   * `degradedTo` is non-null when the recorder stepped the quality down by
   * itself, so the UI can say what happened rather than leaving the driver to
   * discover later that their 1080p footage is 720p. It stays non-null while
   * the session remains degraded — this is the current state, not an edge.
   */
  onThermalChange: (payload: {
    level: ThermalLevel;
    degradedTo: VideoQuality | null;
  }) => void;
};
