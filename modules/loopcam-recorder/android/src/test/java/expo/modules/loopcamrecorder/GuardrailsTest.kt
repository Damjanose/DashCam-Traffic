package expo.modules.loopcamrecorder

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ThermalLevelTest {

  @Test
  fun `folds the android ladder onto the shared four`() {
    assertEquals(ThermalLevel.NOMINAL, ThermalLevel.fromAndroid(0))
    assertEquals(ThermalLevel.FAIR, ThermalLevel.fromAndroid(1))
    assertEquals(ThermalLevel.FAIR, ThermalLevel.fromAndroid(2))
    assertEquals(ThermalLevel.SERIOUS, ThermalLevel.fromAndroid(3))
    assertEquals(ThermalLevel.CRITICAL, ThermalLevel.fromAndroid(4))
  }

  @Test
  fun `treats everything past critical as critical rather than wrapping`() {
    // EMERGENCY and SHUTDOWN. A device reporting these must not fall through to
    // a milder branch — which is what an exhaustive `when` on named constants
    // would have done if a future API level added one.
    assertEquals(ThermalLevel.CRITICAL, ThermalLevel.fromAndroid(5))
    assertEquals(ThermalLevel.CRITICAL, ThermalLevel.fromAndroid(6))
    assertEquals(ThermalLevel.CRITICAL, ThermalLevel.fromAndroid(99))
  }

  @Test
  fun `treats an unknown negative status as nominal`() {
    // Below API 29 there is no thermal service to ask, and the monitor reports
    // a sentinel. Reading that as "hot" would degrade every device that cannot
    // answer the question.
    assertEquals(ThermalLevel.NOMINAL, ThermalLevel.fromAndroid(-1))
  }
}

class GuardrailsThermalTest {

  @Test
  fun `does nothing while the device is cool`() {
    assertEquals(
      GuardrailAction.None,
      Guardrails.forThermal(ThermalLevel.NOMINAL, VideoQuality.HD_1080, true),
    )
    assertEquals(
      GuardrailAction.None,
      Guardrails.forThermal(ThermalLevel.FAIR, VideoQuality.HD_1080, true),
    )
  }

  @Test
  fun `steps down one tier when the platform starts throttling`() {
    assertEquals(
      GuardrailAction.Degrade(VideoQuality.HD_1080),
      Guardrails.forThermal(ThermalLevel.SERIOUS, VideoQuality.UHD_4K, true),
    )
    assertEquals(
      GuardrailAction.Degrade(VideoQuality.HD_720),
      Guardrails.forThermal(ThermalLevel.SERIOUS, VideoQuality.HD_1080, true),
    )
  }

  @Test
  fun `will not step below the tier a plate is still readable at`() {
    // 720p is the floor. Below it the footage stops being able to identify a
    // vehicle, at which point continuing to record is not worth the battery it
    // would still be spending.
    assertEquals(
      GuardrailAction.None,
      Guardrails.forThermal(ThermalLevel.SERIOUS, VideoQuality.HD_720, true),
    )
  }

  @Test
  fun `leaves a deliberately low tier alone`() {
    // Someone who chose 480p for a long buffer on a small phone is already
    // below anywhere this would take them.
    assertEquals(
      GuardrailAction.None,
      Guardrails.forThermal(ThermalLevel.SERIOUS, VideoQuality.SD_480, true),
    )
    assertEquals(
      GuardrailAction.None,
      Guardrails.forThermal(ThermalLevel.SERIOUS, VideoQuality.SD_360, true),
    )
  }

  @Test
  fun `holds the chosen tier when auto-degrade is switched off`() {
    assertEquals(
      GuardrailAction.None,
      Guardrails.forThermal(ThermalLevel.SERIOUS, VideoQuality.UHD_4K, false),
    )
  }

  @Test
  fun `saves and stops at critical even with auto-degrade switched off`() {
    // The switch governs whether quality may be spent to keep going. It is not
    // permission to record until the OS confiscates the camera: at critical the
    // buffer is saved either way.
    assertEquals(
      GuardrailAction.SaveAndStop(SaveTrigger.THERMAL),
      Guardrails.forThermal(ThermalLevel.CRITICAL, VideoQuality.HD_720, false),
    )
    assertEquals(
      GuardrailAction.SaveAndStop(SaveTrigger.THERMAL),
      Guardrails.forThermal(ThermalLevel.CRITICAL, VideoQuality.UHD_4K, true),
    )
  }

  @Test
  fun `does not climb back up when the device cools`() {
    // Rebuilding the session to chase the temperature would drop a clip every
    // time, and a phone that cooled off in the shade is about to heat up again.
    assertEquals(
      GuardrailAction.None,
      Guardrails.forThermal(ThermalLevel.NOMINAL, VideoQuality.HD_720, true),
    )
  }

  @Test
  fun `the ladder ends rather than looping`() {
    assertEquals(VideoQuality.HD_1080, Guardrails.nextTierDown(VideoQuality.UHD_4K))
    assertEquals(VideoQuality.HD_720, Guardrails.nextTierDown(VideoQuality.HD_1080))
    assertNull(Guardrails.nextTierDown(VideoQuality.HD_720))
    assertNull(Guardrails.nextTierDown(VideoQuality.SD_480))
  }
}

class GuardrailsBatteryTest {

  @Test
  fun `stops at or below the threshold`() {
    assertTrue(Guardrails.shouldStopForBattery(15, isCharging = false, thresholdPercent = 15))
    assertTrue(Guardrails.shouldStopForBattery(3, isCharging = false, thresholdPercent = 15))
  }

  @Test
  fun `keeps recording above the threshold`() {
    assertFalse(Guardrails.shouldStopForBattery(16, isCharging = false, thresholdPercent = 15))
    assertFalse(Guardrails.shouldStopForBattery(100, isCharging = false, thresholdPercent = 15))
  }

  @Test
  fun `never stops while charging`() {
    // The case that matters most in practice: a dashcam is usually plugged in,
    // and a phone reading 12% on a car charger is climbing, not dying. Stopping
    // there would end the drive's footage for no reason.
    assertFalse(Guardrails.shouldStopForBattery(5, isCharging = true, thresholdPercent = 15))
    assertFalse(Guardrails.shouldStopForBattery(1, isCharging = true, thresholdPercent = 90))
  }

  @Test
  fun `a threshold of zero disables the check`() {
    assertFalse(Guardrails.shouldStopForBattery(1, isCharging = false, thresholdPercent = 0))
  }

  @Test
  fun `an unknown level is not a low battery`() {
    // Both platforms report -1 before their first reading. Treating that as
    // empty would stop the recorder the instant Play was pressed.
    assertFalse(Guardrails.shouldStopForBattery(-1, isCharging = false, thresholdPercent = 15))
  }
}
