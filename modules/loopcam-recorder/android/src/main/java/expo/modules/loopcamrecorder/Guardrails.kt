package expo.modules.loopcamrecorder

/**
 * How hot the device is. Mirrors `ThermalLevel` on the JS side, and the four
 * levels iOS reports; Android's `PowerManager` has seven, folded onto these by
 * [ThermalLevel.fromAndroid].
 */
enum class ThermalLevel(val jsValue: String) {
  NOMINAL("nominal"),
  FAIR("fair"),
  SERIOUS("serious"),
  CRITICAL("critical");

  companion object {
    /**
     * Fold `PowerManager.THERMAL_STATUS_*` onto the four levels both platforms
     * share.
     *
     * Android's ladder runs NONE, LIGHT, MODERATE, SEVERE, CRITICAL, EMERGENCY,
     * SHUTDOWN. Everything at SEVERE and above collapses to [SERIOUS] or worse
     * because the distinction stops mattering: past SEVERE the platform is
     * throttling, and past CRITICAL it is shutting things down. A recorder that
     * behaved differently at EMERGENCY than at SHUTDOWN would be splitting
     * hairs over which kind of too-late it is.
     */
    fun fromAndroid(status: Int): ThermalLevel = when {
      status <= 0 -> NOMINAL // THERMAL_STATUS_NONE
      status == 1 -> FAIR // LIGHT
      status == 2 -> FAIR // MODERATE
      status == 3 -> SERIOUS // SEVERE
      else -> CRITICAL // CRITICAL, EMERGENCY, SHUTDOWN
    }
  }
}

/** What the recorder should do about the conditions it finds itself in. */
sealed interface GuardrailAction {
  /** Carry on unchanged. */
  data object None : GuardrailAction

  /**
   * Rebuild the session at a lower tier at the next clip boundary.
   *
   * Never mid-clip: a rebuild drops the clip in flight, and a buffer with a
   * hole in it is what this whole feature exists to avoid.
   */
  data class Degrade(val quality: VideoQuality) : GuardrailAction

  /** Save everything in the buffer, then stop the loop. */
  data class SaveAndStop(val trigger: SaveTrigger) : GuardrailAction
}

/**
 * The conditions under which the recorder stops recording what it was asked to,
 * and what it does instead.
 *
 * Pure, and deliberately separated from the monitors that feed it: the policy
 * is the part with judgement in it and the part worth testing, while reading a
 * thermal status or a battery level is platform plumbing that can only be
 * exercised on a device. Everything here is a decision about footage — when to
 * spend resolution to keep recording, and when to stop while stopping is still
 * our choice rather than the operating system's.
 */
object Guardrails {

  /**
   * The tiers a hot device steps down through, hottest-tolerable last.
   *
   * Stops at 720p rather than continuing to 480p: below 720p a number plate is
   * not readable at any useful distance, and footage that cannot identify a
   * vehicle has stopped being evidence. If 720p is still too hot the answer is
   * to stop and keep what we have, not to fill the buffer with pictures of
   * nothing.
   */
  private val DEGRADE_LADDER = listOf(
    VideoQuality.UHD_4K,
    VideoQuality.HD_1080,
    VideoQuality.HD_720,
  )

  /**
   * What to do about [level], given the tier currently recording.
   *
   * [current] is the tier the *session* is running, which after an earlier
   * degrade is not the tier in the config — passing the config's would step
   * down from the same place forever and rebuild the session on every thermal
   * event for no change.
   */
  fun forThermal(
    level: ThermalLevel,
    current: VideoQuality,
    autoDegradeEnabled: Boolean,
  ): GuardrailAction = when (level) {
    // Save first, then stop. In that order and never the reverse: the point of
    // reacting at all is that the footage in hand survives, and a stop that
    // discarded the buffer would invert the whole feature.
    ThermalLevel.CRITICAL -> GuardrailAction.SaveAndStop(SaveTrigger.THERMAL)
    ThermalLevel.SERIOUS -> {
      if (!autoDegradeEnabled) {
        GuardrailAction.None
      } else {
        val next = nextTierDown(current)
        if (next == null) GuardrailAction.None else GuardrailAction.Degrade(next)
      }
    }
    // Deliberately no recovery step. A device that cooled to FAIR is very
    // likely about to heat up again — the sun has not moved and the mount has
    // not changed — and a recorder that rebuilt its session every few minutes
    // chasing the temperature would drop a clip each time it did. The chosen
    // tier comes back at the next Play.
    ThermalLevel.FAIR, ThermalLevel.NOMINAL -> GuardrailAction.None
  }

  /**
   * One tier down, or null at the floor.
   *
   * A tier outside the ladder — 480p or 360p, deliberately chosen by someone
   * who wants a long buffer on a small phone — is already below anywhere this
   * would take it, so it is left alone.
   */
  fun nextTierDown(current: VideoQuality): VideoQuality? {
    val index = DEGRADE_LADDER.indexOf(current)
    if (index < 0 || index == DEGRADE_LADDER.lastIndex) return null
    return DEGRADE_LADDER[index + 1]
  }

  /**
   * Whether a battery reading means "save what we have and stop".
   *
   * Charging is excluded outright rather than folded into the threshold: a
   * phone on a car charger reading 12% is climbing, not dying, and stopping the
   * recorder there would end a drive's footage for no reason at all — which is
   * the exact failure the setting was meant to prevent.
   *
   * A threshold of zero disables the check, per the field's documented
   * contract. A negative or unknown level (-1, which is what both platforms
   * report before their first reading) is not a low battery and must not be
   * treated as one.
   */
  fun shouldStopForBattery(
    levelPercent: Int,
    isCharging: Boolean,
    thresholdPercent: Int,
  ): Boolean {
    if (thresholdPercent <= 0) return false
    if (isCharging) return false
    if (levelPercent < 0) return false
    return levelPercent <= thresholdPercent
  }
}
