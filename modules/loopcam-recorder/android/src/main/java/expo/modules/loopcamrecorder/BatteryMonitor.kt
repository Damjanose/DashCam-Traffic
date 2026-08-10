package expo.modules.loopcamrecorder

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager

/**
 * The battery level and whether it is on a charger.
 *
 * Read on demand from the sticky `ACTION_BATTERY_CHANGED` broadcast rather than
 * held open with a registered receiver: the caller asks at clip boundaries,
 * which are wakeups that already happen, and a battery level does not move
 * meaningfully inside ten seconds. A receiver would wake the process on every
 * one-percent change for the whole drive to answer a question nobody asked —
 * which on a battery-saving feature would be its own small joke.
 *
 * The decision this feeds is [Guardrails.shouldStopForBattery]; nothing here
 * decides anything.
 */
internal class BatteryMonitor(context: Context) {

  private val appContext = context.applicationContext

  /** Battery percentage, or -1 when it cannot be read. */
  val levelPercent: Int
    get() {
      val intent = snapshot() ?: return -1
      val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
      val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
      if (level < 0 || scale <= 0) return -1
      return (level * 100) / scale
    }

  /**
   * Whether the device is plugged in.
   *
   * `EXTRA_STATUS` rather than `EXTRA_PLUGGED`: a phone that has reached 100%
   * on a charger reports `STATUS_FULL` and stops reporting `CHARGING`, and
   * treating that as unplugged would arm the low-battery stop on a device
   * sitting at full on a car charger.
   */
  val isCharging: Boolean
    get() {
      val intent = snapshot() ?: return false
      val status = intent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
      return status == BatteryManager.BATTERY_STATUS_CHARGING ||
        status == BatteryManager.BATTERY_STATUS_FULL
    }

  /**
   * The sticky broadcast. Registering a null receiver against it is a read, not
   * a subscription — nothing is registered and nothing needs unregistering.
   */
  private fun snapshot(): Intent? =
    appContext.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
}
