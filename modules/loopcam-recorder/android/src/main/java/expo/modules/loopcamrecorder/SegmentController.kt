package expo.modules.loopcamrecorder

import android.util.Log
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * The §2.3 state machine and §2.4 ring buffer, kept off the JS thread entirely.
 *
 * All mutation happens on a single-threaded executor, so the buffer, the disk,
 * and the reported status can never disagree about what exists.
 */
class SegmentController(
  private val storage: StorageManager,
  private val recorder: SegmentRecorder,
  private val merger: ClipMerger,
  private val listener: Listener,
) {

  interface Listener {
    fun onStateChanged(status: BufferStatus)
    fun onClipFinished(status: BufferStatus)
    fun onSaved(clip: SavedClip)
    fun onError(code: RecorderErrorCode, message: String)

    /**
     * The device's thermal state, and the tier the session was stepped down to
     * because of it — null while recording at the tier that was asked for.
     */
    fun onThermalChange(level: ThermalLevel, degradedTo: VideoQuality?)
  }

  /**
   * Asked at every clip boundary, so the loop can stop itself before conditions
   * stop it. Both readings come from the platform and neither decides anything:
   * [Guardrails] does.
   */
  interface Conditions {
    val thermalLevel: ThermalLevel
    val batteryPercent: Int
    val isCharging: Boolean
  }

  private val executor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
  private val mergeExecutor = Executors.newSingleThreadExecutor()

  private var config: RecorderConfig = RecorderConfig()
  private var buffer = RingBuffer(config.maxClips)
  private var state: RecorderState = RecorderState.IDLE
  private var sessionId: String? = null
  private var clipIndex = 0
  private var startedAtMs = 0L

  /**
   * Bumped for every clip so a boundary scheduled for a clip that already ended
   * early (an encoder error, say) cannot cut the *next* clip short.
   */
  private var clipGeneration = 0
  private var consecutiveClipFailures = 0

  /**
   * The tier the *session* is running, which after a thermal step-down is not
   * the tier in [config].
   *
   * Held separately rather than written back into the config for two reasons: a
   * degrade must not be persisted — it answers a condition, not a preference —
   * and the next tier down has to be computed from where the session actually
   * is, or every thermal event would step down from the same place and rebuild
   * the session for no change.
   *
   * Null means "recording at what was asked for".
   */
  private var degradedQuality: VideoQuality? = null

  /** The tier actually being recorded right now. */
  private val activeQuality: VideoQuality
    get() = degradedQuality ?: config.videoQuality

  /**
   * Set when a guardrail decides the session must come down at the next clip
   * boundary. Deferred rather than acted on immediately because a rebuild drops
   * the clip in flight, and a hole in the buffer is what all of this exists to
   * prevent.
   */
  private var pendingDegrade: VideoQuality? = null

  /** Platform readings for the guardrails. Null until the module attaches one. */
  private var conditions: Conditions? = null

  /**
   * The last level reported to JS, so an unchanged reading at every clip
   * boundary does not become an event every ten seconds for the whole drive.
   */
  private var lastReportedThermal: ThermalLevel? = null

  /**
   * Set once a guardrail has decided to end the session, and never cleared
   * within it.
   *
   * Without it the stop never happens: [saveThenStop] cuts the in-flight clip
   * to snapshot the buffer, that clip finishing runs [onClipFinished], and the
   * conditions that triggered the guardrail are still true a second later — so
   * it fires again, cuts another clip, and the recorder saves in a loop instead
   * of stopping. A phone hot enough to reach `CRITICAL` would fill the gallery
   * while it did.
   */
  private var guardrailStopInFlight = false

  /** Saves waiting for the clip they cut short to finish finalizing. */
  private val pendingSaves = mutableListOf<PendingSave>()

  private class PendingSave(val trigger: SaveTrigger, val onResult: (Result<SavedClip>) -> Unit)

  fun configure(newConfig: RecorderConfig) = executor.execute {
    config = newConfig
    // Resizing live keeps a mid-drive settings change from restarting capture;
    // shrinking drops the oldest clips immediately (§2.1).
    buffer.resize(newConfig.maxClips).forEach { it.file.delete() }
    // The speed unit reaches the compositor here rather than at the next
    // prepare(): it changes what the next frame draws and nothing else, so
    // making the user stop recording to switch to mph would be theatre.
    recorder.applyLiveConfig(newConfig)
    // `start` is idempotent and returns early when tagging is off, so this
    // covers a toggle in either direction mid-drive: switching it on begins
    // tracking now rather than at the next Play, and switching it off stops the
    // client inside `configure`.
    if (state == RecorderState.RECORDING) {
      LocationTracker.start(newConfig)
    } else {
      LocationTracker.configure(newConfig)
    }
    emitState()
  }

  fun currentConfig(): RecorderConfig = config

  /** Attach the platform readings the guardrails run on. Called once, at setup. */
  fun attachConditions(source: Conditions) = executor.execute { conditions = source }

  fun status(): BufferStatus = BufferStatus(
    state = state,
    clipCount = buffer.size,
    maxClips = buffer.capacity,
    bufferedSec = buffer.totalDurationSec,
    bufferedBytes = buffer.totalSizeBytes,
    elapsedSec = if (startedAtMs == 0L) 0.0 else (now() - startedAtMs) / 1000.0,
  )

  /**
   * PLAY — clear leftover temp clips, start the segment loop (§2.3).
   *
   * [onResult] fires on this executor once the outcome is settled, so the
   * caller's promise resolves with the state that actually took effect rather
   * than a snapshot racing the executor.
   */
  fun start(onResult: (Result<BufferStatus>) -> Unit = {}) = executor.execute {
    if (state != RecorderState.IDLE) {
      onResult(Result.success(status()))
      return@execute
    }
    storage.cleanupOrphanedSessions()
    sessionId = UUID.randomUUID().toString().take(8)
    clipIndex = 0
    consecutiveClipFailures = 0
    buffer = RingBuffer(config.maxClips)
    // A fresh session starts at the tier the driver chose. Carrying a degrade
    // across would mean one hot drive quietly downgrading every later one, and
    // the phone may well have cooled in the car park since.
    degradedQuality = null
    pendingDegrade = null
    lastReportedThermal = null
    guardrailStopInFlight = false

    // Before prepare(), not after: the receiver takes 5–30 s to reach a first
    // fix from cold, and every second of that head start is a second of footage
    // that carries a real speed instead of `--`.
    LocationTracker.start(config)

    // State only advances once the camera is actually bound — reporting
    // "recording" before prepare() succeeds leaves the UI claiming a live
    // buffer that does not exist.
    runCatching { recorder.prepare(config) }
      .onSuccess {
        startedAtMs = now()
        state = RecorderState.RECORDING
        emitState()
        startNextClip()
        onResult(Result.success(status()))
      }
      .onFailure { error ->
        LocationTracker.stop()
        sessionId?.let(storage::deleteSession)
        sessionId = null
        startedAtMs = 0L
        state = RecorderState.IDLE
        emitState()
        fail(RecorderErrorCode.CAMERA_UNAVAILABLE, error)
        onResult(Result.failure(error))
      }
  }

  /** STOP — cancel the in-flight clip, delete the entire buffer (§2.3). */
  fun stop(onResult: (BufferStatus) -> Unit = {}) = executor.execute {
    if (state == RecorderState.IDLE) {
      onResult(status())
      return@execute
    }
    state = RecorderState.STOPPING
    clipGeneration++
    emitState()

    // STOP discards the in-flight clip, so anything waiting on it never gets
    // its file; resolve those saves now instead of stranding them.
    failPendingSaves("Recording stopped before the clip could be saved")
    recorder.stopClip(discard = true)
    recorder.release()
    // STOP discards the buffer, so the samples describing it are equally dead.
    LocationTracker.stop()
    buffer.drain().forEach { it.file.delete() }
    sessionId?.let(storage::deleteSession)
    sessionId = null
    startedAtMs = 0L
    state = RecorderState.IDLE
    emitState()
    onResult(status())
  }

  /**
   * SAVE — freeze the window, merge it on the background queue, and start a
   * fresh buffer immediately. Recording never pauses (§2.3).
   *
   * The in-flight clip is *cut* first rather than skipped. Only finished clips
   * may be merged (§10), but simply ignoring the live one means the footage
   * since the last boundary is lost — and for the first `clipDurationSec` of a
   * session, or in any window straight after a Save, that is everything there
   * is. Pressing Save one second in has to keep that second, so the clip is
   * closed properly and the merge waits for it.
   */
  fun save(trigger: SaveTrigger, onResult: (Result<SavedClip>) -> Unit) = executor.execute {
    if (state != RecorderState.RECORDING) {
      onResult(Result.failure(IllegalStateException("Not recording")))
      return@execute
    }
    pendingSaves += PendingSave(trigger, onResult)
    // Retires the boundary already scheduled for this clip, so that it cannot
    // fire later and cut the *next* clip short.
    clipGeneration++
    recorder.stopClip(discard = false)
  }

  /**
   * Resolve every Save waiting on the clip that was just cut.
   *
   * Runs on the executor after that clip has landed in the buffer, so the
   * window this snapshots is exactly the footage the user asked for. Several
   * waiting saves share one merge: merging twice would hand the same files to
   * two jobs that each delete them when done.
   */
  private fun flushPendingSaves() {
    if (pendingSaves.isEmpty()) return
    val waiting = pendingSaves.toList()
    pendingSaves.clear()

    val snapshot = buffer.snapshot()
    if (snapshot.isEmpty()) {
      // Only reachable when the cut clip yielded no usable file at all — a tap
      // landing within a few frames of Play, or an encoder that dropped the
      // segment outright.
      val error = IllegalStateException("Nothing recorded yet — try again in a moment")
      waiting.forEach { it.onResult(Result.failure(error)) }
      return
    }
    // The new window starts here; ownership of the snapshot's files passes to
    // the merge, which deletes them once the merged file is on disk.
    buffer = RingBuffer(config.maxClips)
    emitState()

    val destination = storage.savedFile()
    val trigger = waiting.first().trigger
    mergeExecutor.execute {
      val result = runCatching { merger.merge(snapshot, destination, config, trigger) }
      result
        .onSuccess { clip ->
          snapshot.forEach { it.file.delete() }
          listener.onSaved(clip)
        }
        .onFailure { fail(RecorderErrorCode.MERGE_FAILED, it) }
      waiting.forEach { it.onResult(result) }
    }
  }

  /** Never leave a Save promise unresolved — JS would hang on it forever. */
  private fun failPendingSaves(reason: String) {
    if (pendingSaves.isEmpty()) return
    val waiting = pendingSaves.toList()
    pendingSaves.clear()
    waiting.forEach { it.onResult(Result.failure(IllegalStateException(reason))) }
  }

  fun release() {
    executor.execute {
      recorder.release()
      LocationTracker.stop()
    }
    executor.shutdown()
    mergeExecutor.shutdown()
  }

  // --- segment loop -------------------------------------------------------

  private fun startNextClip() {
    val session = sessionId ?: return
    val output = storage.clipFile(session, ++clipIndex)
    val generation = ++clipGeneration
    recorder.startClip(
      output = output,
      onFinished = { clip -> executor.execute { onClipFinished(clip) } },
      onError = { error -> executor.execute { onClipFailed(error) } },
    )
    // The clip boundary is scheduled, not polled — nothing wakes the CPU every
    // second just to check the buffer (§6).
    executor.schedule(
      {
        if (state == RecorderState.RECORDING && clipGeneration == generation) {
          recorder.stopClip(discard = false)
        }
      },
      (config.clipDurationSec * 1000).toLong(),
      TimeUnit.MILLISECONDS,
    )
  }

  /**
   * §2.3 / §2.4 — append, evict the oldest if we were already full, delete the
   * evicted file, and immediately roll into the next clip.
   */
  private fun onClipFinished(clip: Clip) {
    if (state != RecorderState.RECORDING) {
      clip.file.delete()
      return
    }
    consecutiveClipFailures = 0
    buffer.push(clip)?.let { evicted ->
      if (!evicted.file.delete()) {
        Log.w(TAG, "Failed to delete evicted clip ${evicted.file.name}")
      }
    }
    listener.onClipFinished(status())

    // The clip boundary is the one moment a rebuild costs nothing: the previous
    // clip is closed and the next has not started, so the buffer takes no gap.
    val degradeTo = pendingDegrade
    if (degradeTo != null) {
      pendingDegrade = null
      rebuildAt(degradeTo)
    } else {
      startNextClip()
    }
    // After the new clip is rolling, so a Save never costs the buffer a frame.
    flushPendingSaves()

    // Last, and only once the loop is running again: a guardrail may stop the
    // session outright, and doing that before the pending saves were flushed
    // would strand them.
    evaluateGuardrails()
  }

  /**
   * Rebuild the capture session at [quality], mid-drive.
   *
   * The one place the session is rebuilt without a Stop, and it exists because
   * the alternative at `SERIOUS` is to keep recording at a tier the platform is
   * already throttling until it takes the camera away entirely.
   *
   * The buffer cannot survive the change. [ClipMerger] is a stream copy: it
   * takes the *first* clip's track format, declares the output track with it,
   * and writes every later clip's samples into that track. Clips at two
   * resolutions in one window would therefore produce a file that is corrupt
   * from the seam onward — and, being a muxer rather than a decoder, it would
   * not raise anything while doing it. iOS has the same constraint by a
   * different route: its export is `AVAssetExportPresetPassthrough`.
   *
   * So the window is merged and saved *before* the rebuild rather than dropped.
   * It costs an extra clip in the gallery, tagged `thermal` so it can be
   * explained, and the ladder allows at most two of those in a session. The
   * alternative was deleting up to ten minutes of footage silently because the
   * phone got warm, which for a dashcam is not a trade at all.
   *
   * A failed rebuild stops the session rather than leaving a UI that claims to
   * be recording into a camera that is no longer bound.
   */
  private fun rebuildAt(quality: VideoQuality) {
    Log.i(TAG, "Thermal step-down: rebuilding at ${quality.jsValue}")
    // Before the rebuild, and unconditionally: after it the buffer's clips and
    // the session disagree about resolution, and nothing downstream checks.
    flushBufferBeforeRebuild()
    degradedQuality = quality
    val degraded = config.copyWithQuality(quality)

    recorder.release()
    runCatching { recorder.prepare(degraded) }
      .onSuccess {
        listener.onThermalChange(lastReportedThermal ?: ThermalLevel.SERIOUS, quality)
        startNextClip()
      }
      .onFailure { error ->
        fail(RecorderErrorCode.CAMERA_UNAVAILABLE, error)
        // Whatever is already in the buffer is worth more than a tidy teardown.
        saveThenStop(SaveTrigger.THERMAL)
      }
  }

  /**
   * Merge whatever the buffer holds into a saved clip, so no merged file ever
   * spans two resolutions.
   *
   * Deliberately not routed through [save]: that cuts the in-flight clip to
   * snapshot the window, and this runs at a boundary where the previous clip
   * has already landed and the next has not started. There is nothing to cut,
   * and asking for one would strand a pending save against a clip that never
   * arrives.
   *
   * An empty buffer — a degrade landing on the first boundary of a session —
   * merges nothing and says nothing.
   */
  private fun flushBufferBeforeRebuild() {
    val snapshot = buffer.snapshot()
    if (snapshot.isEmpty()) return

    buffer = RingBuffer(config.maxClips)
    emitState()

    val destination = storage.savedFile()
    // The config the *snapshot* was recorded at, captured before the rebuild
    // changes it — the sidecar and the merge both read resolution from here.
    val recordedConfig = config.copyWithQuality(activeQuality)
    mergeExecutor.execute {
      runCatching { merger.merge(snapshot, destination, recordedConfig, SaveTrigger.THERMAL) }
        .onSuccess { clip ->
          snapshot.forEach { it.file.delete() }
          listener.onSaved(clip)
        }
        .onFailure { fail(RecorderErrorCode.MERGE_FAILED, it) }
    }
  }

  /**
   * Thermal and battery, checked once per clip.
   *
   * At a clip boundary rather than on a timer: it is a wakeup that already
   * happens, and neither a temperature nor a battery level moves meaningfully
   * inside one clip. Polling either on its own schedule would spend power to
   * find out whether we are spending too much power.
   */
  private fun evaluateGuardrails() {
    if (state != RecorderState.RECORDING) return
    // A stop is already on its way; the conditions that triggered it are still
    // true and would trigger it again on every boundary until it lands.
    if (guardrailStopInFlight) return
    val reading = conditions ?: return

    val level = reading.thermalLevel
    if (level != lastReportedThermal) {
      lastReportedThermal = level
      listener.onThermalChange(level, degradedQuality)
    }

    if (
      Guardrails.shouldStopForBattery(
        levelPercent = reading.batteryPercent,
        isCharging = reading.isCharging,
        thresholdPercent = config.autoStopBatteryPercent,
      )
    ) {
      Log.i(TAG, "Battery at ${reading.batteryPercent}% — saving and stopping")
      saveThenStop(SaveTrigger.LOW_BATTERY)
      return
    }

    when (val action = Guardrails.forThermal(level, activeQuality, config.thermalAutoDegrade)) {
      is GuardrailAction.None -> Unit
      // Taken at the *next* boundary, not here: this runs just after the new
      // clip started rolling, and rebuilding now would drop it.
      is GuardrailAction.Degrade -> pendingDegrade = action.quality
      is GuardrailAction.SaveAndStop -> {
        Log.i(TAG, "Thermal level $level — saving and stopping")
        saveThenStop(action.trigger)
      }
    }
  }

  /**
   * Save the buffer, then stop — in that order, and never the reverse.
   *
   * The whole point of a guardrail firing is that the footage in hand survives
   * the condition that triggered it, and [stop] discards the buffer. Stopping
   * first would mean a feature whose only effect was to lose the drive slightly
   * earlier than the operating system would have.
   *
   * The stop is chained off the save's completion rather than scheduled after
   * it, because a merge takes as long as it takes.
   */
  private fun saveThenStop(trigger: SaveTrigger) {
    if (guardrailStopInFlight) return
    guardrailStopInFlight = true
    save(trigger) { result ->
      result.onFailure { Log.w(TAG, "Guardrail save failed; stopping anyway", it) }
      stop()
    }
  }

  /**
   * A clip that fails to finalize costs one clip, not the drive: the loop rolls
   * into the next segment. Only a run of failures — a camera that is genuinely
   * gone — stops the session, so the buffer never sits silently dead while the
   * UI still shows "recording".
   */
  private fun onClipFailed(error: Throwable) {
    if (state != RecorderState.RECORDING) return
    consecutiveClipFailures++
    fail(RecorderErrorCode.UNKNOWN, error)
    // A Save that cut this clip is waiting on a file that will never arrive.
    // Merge whatever complete clips the window still holds rather than hang.
    flushPendingSaves()

    if (consecutiveClipFailures >= MAX_CONSECUTIVE_CLIP_FAILURES) {
      fail(
        RecorderErrorCode.CAMERA_UNAVAILABLE,
        IllegalStateException("Recording stopped after $consecutiveClipFailures failed clips"),
      )
      stop()
      return
    }

    executor.schedule(
      { if (state == RecorderState.RECORDING) startNextClip() },
      CLIP_RETRY_DELAY_MS,
      TimeUnit.MILLISECONDS,
    )
  }

  private fun emitState() = listener.onStateChanged(status())

  private fun fail(code: RecorderErrorCode, error: Throwable) {
    Log.e(TAG, "Recorder error: $code", error)
    listener.onError(code, error.message ?: code.jsValue)
  }

  private fun now() = System.currentTimeMillis()

  private companion object {
    const val TAG = "LoopCam/Segment"

    /** A run this long means the camera is gone, not glitching. */
    const val MAX_CONSECUTIVE_CLIP_FAILURES = 3
    const val CLIP_RETRY_DELAY_MS = 500L
  }
}

/** Convenience for tests and the merge queue. */
internal fun File.sizeOrZero(): Long = if (exists()) length() else 0L
