import Foundation

protocol SegmentControllerDelegate: AnyObject {
  func segmentControllerDidChangeState(_ status: BufferStatus)
  func segmentControllerDidFinishClip(_ status: BufferStatus)
  func segmentControllerDidSave(_ clip: SavedClip)
  func segmentControllerDidError(_ code: RecorderErrorCode, _ message: String, _ status: BufferStatus)

  /// The device's thermal state, and the tier the session was stepped down to
  /// because of it — nil while recording at the tier that was asked for.
  func segmentControllerDidChangeThermal(_ level: ThermalLevel, degradedTo: VideoQuality?)
}

/// Asked at every clip boundary, so the loop can stop itself before conditions
/// stop it. Both readings come from the platform and neither decides anything:
/// `Guardrails` does.
protocol RecorderConditions: AnyObject {
  var thermalLevel: ThermalLevel { get }
  var batteryPercent: Int { get }
  var isCharging: Bool { get }
}

/// The §2.3 state machine and §2.4 ring buffer.
///
/// All mutation happens on one serial queue, so the buffer, the disk, and the
/// reported status can never disagree about what exists.
final class SegmentController {
  private let queue = DispatchQueue(label: "loopcam.segments")
  private let mergeQueue = DispatchQueue(label: "loopcam.merge", qos: .utility)

  private let storage: StorageManager
  private let recorder: SegmentRecorder
  private let merger: ClipMerger
  private weak var delegate: SegmentControllerDelegate?

  private var config = RecorderConfig()
  private var buffer = RingBuffer(capacity: 12)
  private var state: RecorderState = .idle
  private var sessionId: String?
  private var clipIndex = 0
  private var startedAt: Date?
  private var pendingBoundary: DispatchWorkItem?

  /// The tier the *session* is running, which after a thermal step-down is not
  /// the tier in `config`.
  ///
  /// Held separately rather than written back into the config for two reasons:
  /// a degrade must not be persisted — it answers a condition, not a preference
  /// — and the next tier down has to be computed from where the session
  /// actually is, or every thermal event would step down from the same place
  /// and rebuild the session for no change.
  private var degradedQuality: VideoQuality?

  /// Set when a guardrail decides the session must come down at the next clip
  /// boundary. Deferred rather than acted on immediately because a rebuild
  /// drops the clip in flight.
  private var pendingDegrade: VideoQuality?

  /// The last level reported to JS, so an unchanged reading at every clip
  /// boundary does not become an event every ten seconds for the whole drive.
  private var lastReportedThermal: ThermalLevel?

  /// Set once a guardrail has decided to end the session, and never cleared
  /// within it.
  ///
  /// Without it the stop never happens: `saveThenStop` cuts the in-flight clip
  /// to snapshot the buffer, that clip finishing runs `onClipFinished`, and the
  /// conditions that triggered the guardrail are still true a second later — so
  /// it fires again, cuts another clip, and the recorder saves in a loop
  /// instead of stopping.
  private var guardrailStopInFlight = false

  /// Platform readings for the guardrails. Nil until the module attaches one.
  private weak var conditions: RecorderConditions?

  /// The tier actually being recorded right now.
  private var activeQuality: VideoQuality {
    degradedQuality ?? config.videoQuality
  }

  init(
    storage: StorageManager,
    recorder: SegmentRecorder,
    merger: ClipMerger,
    delegate: SegmentControllerDelegate
  ) {
    self.storage = storage
    self.recorder = recorder
    self.merger = merger
    self.delegate = delegate
  }

  func configure(_ newConfig: RecorderConfig) {
    queue.async {
      self.config = newConfig
      // Resizing live keeps a mid-drive settings change from restarting
      // capture; shrinking drops the oldest clips immediately (§2.1).
      for evicted in self.buffer.resize(to: newConfig.maxClips) {
        try? FileManager.default.removeItem(at: evicted.url)
      }
      // The speed unit reaches the compositor here rather than at the next
      // prepare(): it changes what the next frame draws and nothing else, so
      // making the user stop recording to switch to mph would be theatre.
      self.recorder.applyLiveConfig(newConfig)
      // `start` is idempotent and returns early when tagging is off, so this
      // covers a toggle in either direction mid-drive: switching it on begins
      // tracking now rather than at the next Play, and switching it off stops
      // the client inside `configure`.
      if self.state == .recording {
        LocationTracker.shared.start(config: newConfig)
      } else {
        LocationTracker.shared.configure(newConfig)
      }
      self.emitState()
    }
  }

  var currentConfig: RecorderConfig {
    queue.sync { config }
  }

  /// Attach the platform readings the guardrails run on. Called once, at setup.
  func attachConditions(_ source: RecorderConditions) {
    queue.async { self.conditions = source }
  }

  var status: BufferStatus {
    queue.sync { statusLocked() }
  }

  /// PLAY — clear leftover temp clips, start the segment loop (§2.3).
  func start() {
    queue.async {
      guard self.state == .idle else { return }
      self.storage.cleanupOrphanedSessions()
      let id = UUID().uuidString.prefix(8).lowercased()
      self.sessionId = String(id)
      self.clipIndex = 0
      self.startedAt = Date()
      self.buffer = RingBuffer(capacity: self.config.maxClips)
      // A fresh session starts at the tier the driver chose. Carrying a degrade
      // across would mean one hot drive quietly downgrading every later one,
      // and the phone may well have cooled in the car park since.
      self.degradedQuality = nil
      self.pendingDegrade = nil
      self.lastReportedThermal = nil
      self.guardrailStopInFlight = false
      self.state = .recording
      self.emitState()

      // Before prepare(), not after: the receiver takes 5–30 s to reach a first
      // fix from cold, and every second of that head start is a second of
      // footage that carries a real speed instead of `--`.
      LocationTracker.shared.start(config: self.config)

      do {
        try self.recorder.prepare(config: self.config)
        self.startNextClip()
      } catch {
        LocationTracker.shared.stop()
        self.state = .idle
        self.emitState()
        self.fail(.cameraUnavailable, error)
      }
    }
  }

  /// STOP — cancel the in-flight clip, delete the entire buffer (§2.3).
  func stop() {
    queue.async {
      guard self.state != .idle else { return }
      self.state = .stopping
      self.emitState()

      self.pendingBoundary?.cancel()
      self.recorder.stopClip(discard: true)
      self.recorder.teardown()
      // STOP discards the buffer, so the samples describing it are equally dead.
      LocationTracker.shared.stop()
      for clip in self.buffer.drain() {
        try? FileManager.default.removeItem(at: clip.url)
      }
      if let sessionId = self.sessionId {
        self.storage.deleteSession(sessionId)
      }
      self.sessionId = nil
      self.startedAt = nil
      self.state = .idle
      self.emitState()
    }
  }

  /// SAVE — freeze the window, merge it on a background queue, and start a
  /// fresh buffer immediately. Recording never pauses (§2.3); the in-progress
  /// clip is deliberately left out of the snapshot so a merge can never read a
  /// half-written file (§10) — it becomes the first clip of the new window.
  func save(trigger: SaveTrigger, completion: @escaping (Result<SavedClip, Error>) -> Void) {
    queue.async {
      guard self.state == .recording else {
        completion(.failure(RecorderError.notRecording))
        return
      }
      let snapshot = self.buffer.snapshot()
      guard !snapshot.isEmpty else {
        completion(.failure(RecorderError.emptyBuffer))
        return
      }
      // The new window starts here; the merge owns the snapshot's files and
      // deletes them once the merged file is on disk.
      self.buffer = RingBuffer(capacity: self.config.maxClips)
      self.emitState()

      let destination = self.storage.savedURL()
      let config = self.config
      self.mergeQueue.async {
        do {
          let saved = try self.merger.merge(
            clips: snapshot, destination: destination, config: config, trigger: trigger
          )
          for clip in snapshot {
            try? FileManager.default.removeItem(at: clip.url)
          }
          self.delegate?.segmentControllerDidSave(saved)
          completion(.success(saved))
        } catch {
          // Back onto `queue` — `fail` reads state through `statusLocked()`,
          // which is only safe there.
          self.queue.async { self.fail(.mergeFailed, error) }
          completion(.failure(error))
        }
      }
    }
  }

  func release() {
    queue.async {
      self.pendingBoundary?.cancel()
      self.recorder.teardown()
      LocationTracker.shared.stop()
    }
  }

  // MARK: - segment loop

  private func startNextClip() {
    guard let sessionId else { return }
    clipIndex += 1
    let output = storage.clipURL(sessionId: sessionId, index: clipIndex)

    recorder.startClip(
      output: output,
      onFinished: { [weak self] clip in
        self?.queue.async { self?.onClipFinished(clip) }
      },
      onError: { [weak self] error in
        self?.queue.async { self?.fail(.unknown, error) }
      }
    )

    // The clip boundary is scheduled, not polled — nothing wakes the CPU every
    // second just to check the buffer (§6).
    let boundary = DispatchWorkItem { [weak self] in
      guard let self, self.state == .recording else { return }
      self.recorder.stopClip(discard: false)
    }
    pendingBoundary = boundary
    queue.asyncAfter(deadline: .now() + config.clipDurationSec, execute: boundary)
  }

  /// §2.3 / §2.4 — append, evict the oldest if already full, delete the evicted
  /// file, roll straight into the next clip.
  private func onClipFinished(_ clip: Clip) {
    guard state == .recording else {
      try? FileManager.default.removeItem(at: clip.url)
      return
    }
    if let evicted = buffer.push(clip) {
      try? FileManager.default.removeItem(at: evicted.url)
    }
    delegate?.segmentControllerDidFinishClip(statusLocked())

    // The clip boundary is the one moment a rebuild costs nothing: the previous
    // clip is closed and the next has not started, so the buffer takes no gap.
    if let degradeTo = pendingDegrade {
      pendingDegrade = nil
      rebuild(at: degradeTo)
    } else {
      startNextClip()
    }

    // Last, and only once the loop is running again: a guardrail may stop the
    // session outright.
    evaluateGuardrails()
  }

  /// Rebuild the capture session at `quality`, mid-drive.
  ///
  /// The one place the session is rebuilt without a Stop, and it exists because
  /// the alternative at `.serious` is to keep recording at a tier the platform
  /// is already throttling until it takes the camera away entirely.
  ///
  /// The buffer cannot survive the change. The merge is
  /// `AVAssetExportPresetPassthrough` over an `AVMutableComposition` — the
  /// samples are copied, never re-encoded — so a window holding clips at two
  /// resolutions produces a file whose later half does not match the track it
  /// is in. Android has the same constraint by a different route: its
  /// `MediaMuxer` declares the output track from the *first* clip's format and
  /// writes everything after it into that.
  ///
  /// So the window is merged and saved *before* the rebuild rather than
  /// dropped. It costs an extra clip in the gallery, tagged `thermal` so it can
  /// be explained, and the ladder allows at most two of those in a session. The
  /// alternative was deleting up to ten minutes of footage silently because the
  /// phone got warm, which for a dashcam is not a trade at all.
  ///
  /// A failed rebuild saves and stops rather than leaving a UI that claims to
  /// be recording into a session that is no longer running.
  private func rebuild(at quality: VideoQuality) {
    // Before the rebuild, and unconditionally: after it the buffer's clips and
    // the session disagree about resolution, and nothing downstream checks.
    flushBufferBeforeRebuild()
    degradedQuality = quality
    recorder.teardown()
    do {
      try recorder.prepare(config: config.withQuality(quality))
      delegate?.segmentControllerDidChangeThermal(
        lastReportedThermal ?? .serious, degradedTo: quality
      )
      startNextClip()
    } catch {
      fail(.cameraUnavailable, error)
      // Whatever is already in the buffer is worth more than a tidy teardown.
      saveThenStop(trigger: .thermal)
    }
  }

  /// Merge whatever the buffer holds into a saved clip, so no merged file ever
  /// spans two resolutions.
  ///
  /// Deliberately not routed through `save`: that cuts the in-flight clip to
  /// snapshot the window, and this runs at a boundary where the previous clip
  /// has already landed and the next has not started. There is nothing to cut.
  ///
  /// An empty buffer — a degrade landing on the first boundary of a session —
  /// merges nothing and says nothing.
  private func flushBufferBeforeRebuild() {
    let snapshot = buffer.snapshot()
    guard !snapshot.isEmpty else { return }

    buffer = RingBuffer(capacity: config.maxClips)
    emitState()

    let destination = storage.savedURL()
    // The config the *snapshot* was recorded at, captured before the rebuild
    // changes it — the sidecar and the merge both read resolution from here.
    let recordedConfig = config.withQuality(activeQuality)
    mergeQueue.async { [weak self] in
      guard let self else { return }
      do {
        let saved = try self.merger.merge(
          clips: snapshot, destination: destination, config: recordedConfig, trigger: .thermal
        )
        // The merger does not own its inputs — `save` deletes them too. Without
        // this the temp session keeps every pre-degrade clip until the next
        // orphan sweep, which on a 10-minute buffer at 1080p is a spare 400 MB.
        for clip in snapshot {
          try? FileManager.default.removeItem(at: clip.url)
        }
        self.delegate?.segmentControllerDidSave(saved)
      } catch {
        self.queue.async { self.fail(.mergeFailed, error) }
      }
    }
  }

  /// Thermal and battery, checked once per clip.
  ///
  /// At a clip boundary rather than on a timer: it is a wakeup that already
  /// happens, and neither a temperature nor a battery level moves meaningfully
  /// inside one clip. Polling either on its own schedule would spend power to
  /// find out whether we are spending too much power.
  private func evaluateGuardrails() {
    // A stop is already on its way; the conditions that triggered it are still
    // true and would trigger it again on every boundary until it lands.
    guard state == .recording, !guardrailStopInFlight, let reading = conditions else { return }

    let level = reading.thermalLevel
    if level != lastReportedThermal {
      lastReportedThermal = level
      delegate?.segmentControllerDidChangeThermal(level, degradedTo: degradedQuality)
    }

    if Guardrails.shouldStopForBattery(
      levelPercent: reading.batteryPercent,
      isCharging: reading.isCharging,
      thresholdPercent: config.autoStopBatteryPercent
    ) {
      saveThenStop(trigger: .lowBattery)
      return
    }

    switch Guardrails.forThermal(
      level: level, current: activeQuality, autoDegradeEnabled: config.thermalAutoDegrade
    ) {
    case .none:
      break
    // Taken at the *next* boundary, not here: this runs just after the new clip
    // started rolling, and rebuilding now would drop it.
    case .degrade(let quality):
      pendingDegrade = quality
    case .saveAndStop(let trigger):
      saveThenStop(trigger: trigger)
    }
  }

  /// Save the buffer, then stop — in that order, and never the reverse.
  ///
  /// The whole point of a guardrail firing is that the footage in hand survives
  /// the condition that triggered it, and `stop()` discards the buffer.
  /// Stopping first would mean a feature whose only effect was to lose the
  /// drive slightly earlier than the operating system would have.
  ///
  /// `save` already hops to `queue`, and this is called from it — so the stop
  /// is chained off the completion rather than scheduled after it, because a
  /// merge takes as long as it takes.
  private func saveThenStop(trigger: SaveTrigger) {
    guard !guardrailStopInFlight else { return }
    guardrailStopInFlight = true
    save(trigger: trigger) { [weak self] _ in
      self?.stop()
    }
  }

  private func statusLocked() -> BufferStatus {
    BufferStatus(
      state: state,
      clipCount: buffer.count,
      maxClips: buffer.capacity,
      bufferedSec: buffer.totalDurationSec,
      bufferedBytes: buffer.totalSizeBytes,
      elapsedSec: startedAt.map { Date().timeIntervalSince($0) } ?? 0
    )
  }

  private func emitState() {
    delegate?.segmentControllerDidChangeState(statusLocked())
  }

  /// Must be called on `queue`: it reads state via `statusLocked()` and hands
  /// the result to the delegate, so the delegate never has to reach back into
  /// `status` — doing so from here would re-enter `queue` and deadlock.
  private func fail(_ code: RecorderErrorCode, _ error: Error) {
    delegate?.segmentControllerDidError(code, error.localizedDescription, statusLocked())
  }
}
