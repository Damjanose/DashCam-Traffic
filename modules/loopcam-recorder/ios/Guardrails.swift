import Foundation

/// How hot the device is. Mirrors `ThermalLevel` on the JS side and
/// `ThermalLevel` in the Android module — the two platforms must behave the
/// same, because a driver comparing an iPhone and an Android in the same car
/// should not see two different recorders.
enum ThermalLevel: String {
  case nominal
  case fair
  case serious
  case critical

  /// `ProcessInfo.ThermalState` maps one-to-one; the enum exists so the policy
  /// below does not depend on Foundation and so the JS value is stated once.
  init(_ state: ProcessInfo.ThermalState) {
    switch state {
    case .nominal: self = .nominal
    case .fair: self = .fair
    case .serious: self = .serious
    case .critical: self = .critical
    // A state added by a future OS is not a reason to assume the device is
    // cool: unknown heat is treated as the worst case this file knows how to
    // respond to proportionately.
    @unknown default: self = .serious
    }
  }
}

/// What the recorder should do about the conditions it finds itself in.
enum GuardrailAction: Equatable {
  /// Carry on unchanged.
  case none

  /// Rebuild the session at a lower tier at the next clip boundary. Never
  /// mid-clip: a rebuild drops the clip in flight, and a hole in the buffer is
  /// what this whole feature exists to avoid.
  case degrade(VideoQuality)

  /// Save everything in the buffer, then stop the loop.
  case saveAndStop(SaveTrigger)
}

/// The conditions under which the recorder stops recording what it was asked
/// to, and what it does instead.
///
/// Pure, and deliberately separated from the monitors that feed it: the policy
/// is the part with judgement in it, while reading a thermal state or a battery
/// level is platform plumbing. The Android module holds the same rules in
/// `Guardrails.kt`, where they are unit-tested on the JVM — any change here
/// belongs there too.
enum Guardrails {

  /// The tiers a hot device steps down through, hottest-tolerable last.
  ///
  /// Stops at 720p rather than continuing to 480p: below 720p a number plate is
  /// not readable at any useful distance, and footage that cannot identify a
  /// vehicle has stopped being evidence. If 720p is still too hot, the answer
  /// is to stop and keep what we have.
  private static let degradeLadder: [VideoQuality] = [.uhd4k, .hd1080, .hd720]

  /// What to do about `level`, given the tier currently recording.
  ///
  /// `current` is the tier the *session* is running, which after an earlier
  /// degrade is not the tier in the config — passing the config's would step
  /// down from the same place forever and rebuild the session on every thermal
  /// event for no change.
  static func forThermal(
    level: ThermalLevel,
    current: VideoQuality,
    autoDegradeEnabled: Bool
  ) -> GuardrailAction {
    switch level {
    // Save first, then stop. In that order and never the reverse: the point of
    // reacting at all is that the footage in hand survives.
    case .critical:
      return .saveAndStop(.thermal)
    case .serious:
      guard autoDegradeEnabled, let next = nextTierDown(current) else { return .none }
      return .degrade(next)
    // Deliberately no recovery step. A device that cooled to fair is very
    // likely about to heat up again — the sun has not moved and the mount has
    // not changed — and a recorder that rebuilt its session chasing the
    // temperature would drop a clip every time it did.
    case .fair, .nominal:
      return .none
    }
  }

  /// One tier down, or nil at the floor.
  ///
  /// A tier outside the ladder — 480p or 360p, deliberately chosen for a long
  /// buffer on a small phone — is already below anywhere this would take it.
  static func nextTierDown(_ current: VideoQuality) -> VideoQuality? {
    guard
      let index = degradeLadder.firstIndex(of: current),
      index < degradeLadder.count - 1
    else { return nil }
    return degradeLadder[index + 1]
  }

  /// Whether a battery reading means "save what we have and stop".
  ///
  /// Charging is excluded outright rather than folded into the threshold: a
  /// phone on a car charger reading 12% is climbing, not dying, and stopping
  /// there would end a drive's footage for no reason at all — the exact failure
  /// the setting was meant to prevent.
  ///
  /// A threshold of zero disables the check, per the field's documented
  /// contract. A negative level — which `UIDevice` reports before its first
  /// reading, and whenever monitoring is off — is not a low battery.
  static func shouldStopForBattery(
    levelPercent: Int,
    isCharging: Bool,
    thresholdPercent: Int
  ) -> Bool {
    guard thresholdPercent > 0 else { return false }
    guard !isCharging else { return false }
    guard levelPercent >= 0 else { return false }
    return levelPercent <= thresholdPercent
  }
}
