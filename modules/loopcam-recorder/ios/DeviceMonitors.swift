import Foundation
import UIKit

/// What the OS thinks of the device's temperature, and nothing more.
///
/// The judgement about what to *do* lives in `Guardrails`, which is pure; this
/// is the platform half, which can only be exercised on a device. Keeping the
/// two apart is what lets the policy be verified at all — the Android module
/// unit-tests the same rules on the JVM.
///
/// iOS is stricter than Android here: at `.critical` the system will terminate
/// a capture session on its own. So the rule is the same and for the same
/// reason — save the buffer while saving it is still our decision.
final class ThermalMonitor {
  private let onChange: (ThermalLevel) -> Void
  private var observer: NSObjectProtocol?

  var level: ThermalLevel { ThermalLevel(ProcessInfo.processInfo.thermalState) }

  init(onChange: @escaping (ThermalLevel) -> Void) {
    self.onChange = onChange
  }

  /// Idempotent: starting twice would deliver every change twice.
  func start() {
    guard observer == nil else { return }
    observer = NotificationCenter.default.addObserver(
      forName: ProcessInfo.thermalStateDidChangeNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      guard let self else { return }
      self.onChange(self.level)
    }
    // The notification only fires on *changes*, so a session started on an
    // already hot phone — the second drive of the afternoon — would otherwise
    // hear nothing until it got hotter still.
    onChange(level)
  }

  func stop() {
    observer.map(NotificationCenter.default.removeObserver)
    observer = nil
  }

  deinit {
    stop()
  }
}

/// The battery level and whether it is on a charger.
///
/// `UIDevice.isBatteryMonitoringEnabled` is switched on at module creation and
/// left on; these are cheap property reads once it is. Read at clip boundaries
/// rather than observed, because a battery level does not move meaningfully
/// inside one clip and a notification subscription would wake the process on
/// every one-percent change for the whole drive — which on a battery-saving
/// feature would be its own small joke.
enum BatteryMonitor {

  /// Battery percentage, or -1 when it cannot be read.
  ///
  /// `UIDevice` reports `batteryLevel` as -1 until monitoring is enabled and
  /// the first reading lands. That is passed straight through rather than
  /// clamped to 0, because `Guardrails` has to be able to tell "unknown" from
  /// "empty" — clamping would stop the recorder the instant Play was pressed.
  static var levelPercent: Int {
    let level = UIDevice.current.batteryLevel
    guard level >= 0 else { return -1 }
    return Int((level * 100).rounded())
  }

  /// Whether the device is plugged in.
  ///
  /// `.full` counts as charging alongside `.charging`: a phone that has reached
  /// 100% on a car charger reports full and stops reporting charging, and
  /// reading that as unplugged would arm the low-battery stop on a device
  /// sitting at 100% on a charger.
  static var isCharging: Bool {
    let state = UIDevice.current.batteryState
    return state == .charging || state == .full
  }
}
