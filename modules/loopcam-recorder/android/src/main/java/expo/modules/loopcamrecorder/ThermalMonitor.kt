package expo.modules.loopcamrecorder

import android.content.Context
import android.os.Build
import android.os.PowerManager
import android.util.Log

/**
 * What the OS thinks of the device's temperature, and nothing more.
 *
 * The judgement about what to *do* lives in [Guardrails], which is pure and
 * tested; this is the platform half, which can only be exercised on a device.
 * Keeping the two apart is what lets the policy be verified at all.
 *
 * A dashcam occupies the worst thermal position a phone ever does: stuck to
 * glass, in direct sun, no airflow, usually charging. Past
 * `THERMAL_STATUS_SEVERE` the platform throttles the CPU and GPU on its own,
 * and past `CRITICAL` it will shut the camera down — with no warning to the
 * driver, mid-drive, which is exactly the failure the rolling buffer exists to
 * prevent. Reacting a step earlier turns that into an announced, deliberate
 * step down.
 *
 * `addThermalStatusListener` is API 29 and `minSdkVersion` is 26, so on older
 * devices this reports NOMINAL forever and the recorder behaves as it always
 * has. That is the honest answer: there is no thermal service to ask.
 */
internal class ThermalMonitor(
  context: Context,
  private val onChange: (ThermalLevel) -> Unit,
) : AutoCloseable {

  private val power = context.applicationContext
    .getSystemService(Context.POWER_SERVICE) as PowerManager

  private var listener: PowerManager.OnThermalStatusChangedListener? = null

  val level: ThermalLevel
    get() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      ThermalLevel.fromAndroid(power.currentThermalStatus)
    } else {
      ThermalLevel.NOMINAL
    }

  /** Idempotent: starting twice would deliver every change twice. */
  fun start() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
    if (listener != null) return

    val callback = PowerManager.OnThermalStatusChangedListener { status ->
      val mapped = ThermalLevel.fromAndroid(status)
      Log.i(TAG, "thermal status $status -> $mapped")
      onChange(mapped)
    }
    listener = callback
    power.addThermalStatusListener(callback)
    // The listener only fires on *changes*, so a session started on an already
    // hot phone — the second drive of the afternoon — would otherwise hear
    // nothing until it got hotter still.
    onChange(level)
  }

  override fun close() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
    listener?.let(power::removeThermalStatusListener)
    listener = null
  }

  private companion object {
    const val TAG = "LoopCam/Thermal"
  }
}
