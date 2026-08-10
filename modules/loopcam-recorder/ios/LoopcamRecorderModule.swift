import AVFoundation
import ExpoModulesCore
import UIKit

/// JS-facing surface of the recording engine (§3).
///
/// Nothing here does timing-sensitive work: every call hands off to
/// `SegmentController`, which owns the loop on its own queue. The bridge is a
/// control channel, not part of the recording path (§3.1).
public class LoopcamRecorderModule: Module, SegmentControllerDelegate {
  private let storage = StorageManager()
  private lazy var recorder = AVSegmentRecorder()
  private lazy var controller = SegmentController(
    storage: storage,
    recorder: recorder,
    merger: ClipMerger(storage: storage),
    delegate: self
  )
  /// Live Activity button taps. Held so `OnDestroy` can drop them — a reload
  /// otherwise leaves a dead module answering the Lock Screen.
  private var liveActivityObservers: [NSObjectProtocol] = []

  /// The thermal listener. Its callback only refreshes `latestThermal` — the
  /// guardrails are evaluated at clip boundaries rather than on the platform's
  /// schedule, so a device flapping between two levels cannot rebuild the
  /// session twice a second.
  private lazy var thermalMonitor = ThermalMonitor { [weak self] level in
    self?.latestThermal = level
  }

  private var latestThermal: ThermalLevel = .nominal

  /// What the guardrails read, bridged to the platform monitors.
  ///
  /// A separate object rather than the module itself, so `SegmentController`
  /// depends on three readings instead of on the whole bridge.
  private lazy var deviceConditions = DeviceConditions(module: self)

  /// Reads the module's monitors on the controller's behalf.
  fileprivate final class DeviceConditions: RecorderConditions {
    private weak var module: LoopcamRecorderModule?

    init(module: LoopcamRecorderModule) {
      self.module = module
    }

    var thermalLevel: ThermalLevel { module?.latestThermal ?? .nominal }
    var batteryPercent: Int { BatteryMonitor.levelPercent }
    var isCharging: Bool { BatteryMonitor.isCharging }
  }

  /// Whether the buffer survives the screen locking.
  ///
  /// Two background modes are declared (Info.plist `UIBackgroundModes`), and
  /// each is only *live* when its feature is switched on: `audio` needs the
  /// `AVAudioSession` that adding the mic input activates, and `location` needs
  /// `allowsBackgroundLocationUpdates`, which the tracker only sets when tagging
  /// is on. With both off iOS suspends the process the moment the phone locks
  /// and the loop stops — silently, mid-drive, which is the one failure this app
  /// must not have.
  private var survivesLock: Bool {
    let config = controller.currentConfig
    return config.audioEnabled || config.locationTaggingEnabled
  }

  /// Pin the screen awake only when nothing else can carry the session.
  ///
  /// This used to be unconditional, which meant a two-hour drive lit a display
  /// for two hours: 1.5–3 W in a sunlit car, more than the camera, the encoder
  /// and the receiver put together, and the largest single reason the phone
  /// came off the bracket hot. The awake screen is the *fallback* for a config
  /// with no background mode, not the mechanism.
  ///
  /// Distinct from driving mode's blackout, which drops the brightness under a
  /// screen that is still formally awake. Both are wanted: that one decides
  /// what the panel draws, this one decides whether iOS may sleep at all.
  private func applyIdleTimer() {
    let pin = !survivesLock
    DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = pin }
  }

  public func definition() -> ModuleDefinition {
    Name("LoopcamRecorder")

    Events(
      "onStateChange",
      "onClipFinished",
      "onSaved",
      "onStorageWarning",
      "onError",
      "onThermalChange"
    )

    OnCreate {
      // Before anything reads the config: the controller starts on the type's
      // defaults, and a Play issued before JS has pushed anything — a Lock
      // Screen tap, a relaunch — must use the camera the user actually chose.
      let stored = ConfigStore.load()
      self.controller.configure(stored)
      // So `getLocationStatus` can answer "disabled" before the first Play,
      // rather than reporting a permission problem the user has not got.
      LocationTracker.shared.configure(stored)
      // §7.2 — a temp session that survived a crash is orphaned by definition.
      self.storage.cleanupOrphanedSessions()
      // §6 — needed for the low-battery auto-save-and-stop threshold.
      UIDevice.current.isBatteryMonitoringEnabled = true
      self.observeLiveActivity()
      // Started with the module rather than with a recording: the observer is
      // free when nothing is changing, and a session begun on an already-hot
      // phone should know that at Play rather than at the first clip boundary.
      self.thermalMonitor.start()
      self.controller.attachConditions(self.deviceConditions)
    }

    OnDestroy {
      self.liveActivityObservers.forEach(NotificationCenter.default.removeObserver)
      self.liveActivityObservers = []
      // The session dies with the module, so the card has to go with it rather
      // than sit on the Lock Screen offering buttons that no longer land.
      LiveActivityBridge.postEnd()
      self.thermalMonitor.stop()
      self.controller.release()
    }

    AsyncFunction("configure") { (config: RecorderConfig) in
      // Persisted as well as applied, so the choice survives a relaunch. The
      // controller's copy alone would reset to the type's defaults on every
      // cold start, which is not a settings screen.
      ConfigStore.save(config)
      self.controller.configure(config)
      // Turning audio off mid-drive with location also off would otherwise
      // leave iOS free to sleep a session that can no longer survive it — and
      // the reverse, turning either back on, should give the screen up again.
      if self.controller.status.state != .idle {
        self.applyIdleTimer()
      }
    }

    Function("getConfig") {
      self.controller.currentConfig.asDictionary()
    }

    Function("getCapabilities") {
      CameraProbe.capabilities()
    }

    AsyncFunction("requestPermissions") { (promise: Promise) in
      AVCaptureDevice.requestAccess(for: .video) { videoGranted in
        AVCaptureDevice.requestAccess(for: .audio) { audioGranted in
          // Asked at the same moment as camera and mic, and deliberately not
          // gating the promise: a driver who refuses location still gets a
          // working dashcam, one whose footage stamps `--` where the speed
          // would be. Asking here rather than at Play also keeps the system
          // dialog off the screen of someone who has just started recording,
          // quite possibly while already moving.
          LocationTracker.shared.requestAuthorization()
          promise.resolve(videoGranted && audioGranted)
        }
      }
    }

    /// Whether recording could start right now without a prompt. Synchronous
    /// and side-effect free on purpose: it is asked on mount to decide whether
    /// the viewfinder may light up, and a screen opening is not the moment to
    /// throw a system dialog at someone who has not asked for anything yet.
    Function("hasPermissions") {
      AVCaptureDevice.authorizationStatus(for: .video) == .authorized
        && AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
    }

    /// Why the burned-in speed is reading `--`, for Settings to explain.
    ///
    /// A permanently blank speed field has several quite different causes — no
    /// lock yet, a tunnel, a refused permission, precise location switched off
    /// — and on a screen the driver only looks at while parked, guessing which
    /// is not something to leave to them.
    Function("getLocationStatus") {
      LocationTracker.shared.status().rawValue
    }

    /// Light the viewfinder without recording.
    ///
    /// On iOS this is the ordinary capture session with no clip open against
    /// it: `prepare` configures the inputs and publishes to the preview bus,
    /// and nothing reaches disk until `startClip`. So standby costs a running
    /// session and no files — which is why there is no separate preview path
    /// here the way there is on Android.
    AsyncFunction("startPreview") {
      // Not fatal: a camera that will not open leaves the screen dark, which is
      // what it would have been anyway. Play is where that has to be reported,
      // because that is where it costs footage.
      try? self.recorder.prepare(config: self.controller.currentConfig)
    }

    AsyncFunction("stopPreview") {
      // A live session's own preview is not this function's to take down.
      guard self.controller.status.state == .idle else { return }
      self.recorder.teardown()
    }

    /// PLAY.
    AsyncFunction("start") { () -> [String: Any] in
      // §5.2 — iOS has no foreground-service equivalent. An active audio
      // session (configured in AVSegmentRecorder) or background location is
      // what buys background time; see `applyIdleTimer` for when the screen has
      // to stay up instead.
      self.applyIdleTimer()
      self.controller.start()
      // The Lock Screen card is the only control surface once the phone locks.
      LiveActivityBridge.post(LiveActivityBridge.start, self.controller.status)
      return self.controller.status.asDictionary()
    }

    /// STOP.
    AsyncFunction("stop") { () -> [String: Any] in
      self.controller.stop()
      DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = false }
      LiveActivityBridge.postEnd()
      return self.controller.status.asDictionary()
    }

    /// SAVE — resolves once the merged file is on disk; recording never pauses.
    AsyncFunction("save") { (promise: Promise) in
      self.controller.save(trigger: .manual) { result in
        switch result {
        case .success(let clip):
          promise.resolve(clip.asDictionary())
        case .failure(let error):
          promise.reject("ERR_SAVE_FAILED", error.localizedDescription)
        }
      }
    }

    Function("getStatus") {
      self.controller.status.asDictionary()
    }

    AsyncFunction("listSavedClips") { () -> [[String: Any?]] in
      self.savedClips().map { $0.asDictionary() }
    }

    AsyncFunction("deleteSavedClip") { (id: String) in
      guard let clip = self.savedClips().first(where: { $0.id == id }) else { return }
      // The marker goes with its clip; an orphan would silently protect the
      // next clip that happened to land on the same timestamped name.
      try? FileManager.default.removeItem(at: self.storage.protectionMarkerURL(for: clip.url))
      try? FileManager.default.removeItem(at: clip.url)
      if let metadataURL = clip.metadataURL {
        try? FileManager.default.removeItem(at: metadataURL)
      }
    }

    AsyncFunction("setClipProtected") { (id: String, isProtected: Bool) in
      guard let clip = self.savedClips().first(where: { $0.id == id }) else { return }
      self.storage.setProtected(clip.url, isProtected)
    }

    AsyncFunction("getStorageStatus") { () -> [String: Any] in
      let footprint = self.storage.savedFootprint()
      return self.storage.storageStatus(
        savedClipCount: footprint.count,
        savedBytes: footprint.bytes
      ).asDictionary()
    }

    AsyncFunction("cleanupOrphanedClips") { () -> Int in
      self.storage.cleanupOrphanedSessions()
    }

    View(LoopcamRecorderView.self) {
      // No `lens` prop: which camera records is `RecorderConfig.cameraMode`,
      // owned by the controller. A view prop that also selected it could only
      // ever be the second, disagreeing source of truth.
      Prop("resizeMode") { (view: LoopcamRecorderView, mode: String) in
        view.setResizeMode(mode)
      }
    }
  }

  // MARK: - SegmentControllerDelegate

  func segmentControllerDidChangeState(_ status: BufferStatus) {
    sendEvent("onStateChange", status.asDictionary())
    if status.state != .idle {
      LiveActivityBridge.post(LiveActivityBridge.update, status)
    }
  }

  /// The card is repainted here rather than on a timer: the buffer figure only
  /// changes when a clip closes (§2.4), and a Live Activity update per second
  /// would burn the system's update budget for a number that had not moved.
  func segmentControllerDidFinishClip(_ status: BufferStatus) {
    sendEvent("onClipFinished", status.asDictionary())
    LiveActivityBridge.post(LiveActivityBridge.update, status)
  }

  func segmentControllerDidSave(_ clip: SavedClip) {
    sendEvent("onSaved", clip.asDictionary() as [String: Any])
    LiveActivityBridge.post(LiveActivityBridge.update, controller.status, banner: "Clip saved")

    // A save is the only moment saved storage grows, so the only moment the
    // budget can be breached (§7.2).
    let deleted = storage.enforceBudget()
    let footprint = storage.savedFootprint()
    let status = storage.storageStatus(
      savedClipCount: footprint.count,
      savedBytes: footprint.bytes
    )
    if !deleted.isEmpty || status.lowSpaceWarning {
      var payload = status.asDictionary()
      payload["deletedClipIds"] = deleted
      sendEvent("onStorageWarning", payload)
    }
  }

  func segmentControllerDidError(_ code: RecorderErrorCode, _ message: String, _ status: BufferStatus) {
    sendEvent("onError", ["code": code.rawValue, "message": message])
    LiveActivityBridge.post(LiveActivityBridge.update, status, banner: message)
  }

  func segmentControllerDidChangeThermal(_ level: ThermalLevel, degradedTo: VideoQuality?) {
    sendEvent(
      "onThermalChange",
      ["level": level.rawValue, "degradedTo": degradedTo?.rawValue as Any]
    )
  }

  // MARK: - Lock Screen controls

  /// Both handlers mirror the Android notification actions: they run the *same*
  /// engine calls as the JS buttons, so a Save from the Lock Screen is
  /// indistinguishable downstream — JS still hears `onSaved` (§3.1).
  private func observeLiveActivity() {
    let center = NotificationCenter.default
    liveActivityObservers = [
      center.addObserver(forName: LiveActivityBridge.saveRequested, object: nil, queue: nil) { [weak self] _ in
        self?.saveFromLiveActivity()
      },
      center.addObserver(forName: LiveActivityBridge.stopRequested, object: nil, queue: nil) { [weak self] _ in
        self?.stopFromLiveActivity()
      },
    ]
  }

  /// Save cuts the in-flight clip and waits for the merge (§2.3), which can take
  /// until the next clip boundary. With the phone locked the card is the only
  /// feedback there is, so it has to say something immediately — otherwise a
  /// working Save is indistinguishable from a dead button.
  private func saveFromLiveActivity() {
    LiveActivityBridge.post(LiveActivityBridge.update, controller.status, banner: "Saving…")
    controller.save(trigger: .manual) { [weak self] result in
      guard let self else { return }
      switch result {
      case .success:
        // `segmentControllerDidSave` already repainted the card with the
        // "Clip saved" banner, and JS was told. Nothing left to do here.
        break
      case .failure(let error):
        LiveActivityBridge.post(
          LiveActivityBridge.update,
          self.controller.status,
          banner: error.localizedDescription
        )
      }
    }
  }

  private func stopFromLiveActivity() {
    LiveActivityBridge.post(LiveActivityBridge.update, controller.status, banner: "Stopping…")
    controller.stop()
    DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = false }
    LiveActivityBridge.postEnd()
  }

  // MARK: - saved clips

  /// §7.1 — the saved directory *is* the index: one .mp4 plus an optional .json
  /// sidecar per incident. No database to fall out of sync with disk.
  private func savedClips() -> [SavedClip] {
    let fm = FileManager.default
    guard let urls = try? fm.contentsOfDirectory(
      at: storage.savedRoot,
      includingPropertiesForKeys: [.contentModificationDateKey]
    ) else { return [] }

    return urls
      .filter { $0.pathExtension == "mp4" }
      .sorted { lhs, rhs in storage.modifiedAt(lhs) > storage.modifiedAt(rhs) }
      .map { url in
        let sidecar = storage.metadataURL(for: url)
        let id = url.deletingPathExtension().lastPathComponent
        return SavedClip(
          id: id,
          url: url,
          metadataURL: fm.fileExists(atPath: sidecar.path) ? sidecar : nil,
          createdAtMs: storage.modifiedAt(url).timeIntervalSince1970 * 1000,
          durationSec: storage.durationSec(at: url),
          sizeBytes: storage.fileSize(at: url),
          isProtected: storage.isProtected(url),
          trigger: .manual
        )
      }
  }
}
