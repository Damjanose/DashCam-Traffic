import { useMemo } from 'react';
import { Platform, Pressable, SafeAreaView, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  BITRATE_MBPS,
  BUFFER_DURATION_OPTIONS,
  CAMERA_MODE_LABELS,
  CAMERA_MODE_UNAVAILABLE,
  estimatedBufferBytes,
  LoopcamRecorder,
  nearestBufferDuration,
  QUALITY_LADDER,
  type CameraMode,
  type LocationStatus,
  type SpeedUnit,
  type VideoQuality,
} from '../../modules/loopcam-recorder';
import { SettingRow, SettingSwitch } from '../components/SettingRow';
import { useRecorder } from '../hooks/useRecorder';
import { colors, legend, radius } from '../theme';
import { STATUS_BAR_INSET } from './RecorderScreen';

const MODES: CameraMode[] = ['back', 'front', 'both'];

/**
 * How long the driving screen waits before going dark.
 *
 * "Never" is offered but is not the default: an hour of lit display is the
 * single most expensive thing this app can do, and on a dash mount nobody is
 * looking at it anyway. The delays are short because the screen's only job
 * after the phone is seated is to be woken deliberately.
 */
const DIM_DELAYS: readonly { sec: number; label: string }[] = [
  { sec: 10, label: 'Dim after 10 seconds' },
  { sec: 20, label: 'Dim after 20 seconds' },
  { sec: 60, label: 'Dim after 1 minute' },
  { sec: 0, label: 'Never dim' },
];

const SPEED_UNITS: { value: SpeedUnit; label: string }[] = [
  { value: 'kmh', label: 'km/h' },
  { value: 'mph', label: 'mph' },
];

/**
 * Rough disk cost of a loop length, for the note under each row.
 *
 * Deliberately coarse — the number comes off an average-bitrate estimate, so a
 * figure like "1.47 GB" would claim a precision the projection does not have,
 * and the only question it needs to answer is whether the phone has room for
 * that choice. Rounding to tens of MB stops above 100 MB, or half a minute at
 * 360p — genuinely ~3 MB — would round to nothing and read as a broken readout.
 */
/**
 * What a tier costs per hour of recording, and how that compares.
 *
 * Storage only. Higher tiers also cost more battery — more pixels through the
 * encoder, more bytes to flash, more heat out of both — but by how much is a
 * measurement nobody has taken on this app yet
 * (docs/benchmarks/battery-protocol.md), and a fabricated percentage on a
 * settings screen is worse than no percentage at all.
 */
const tierNote = (quality: VideoQuality) => {
  const gbPerHour = (BITRATE_MBPS[quality] * 3600) / 8 / 1000;
  const relative = BITRATE_MBPS[quality] / BITRATE_MBPS['1080p'];
  const comparison =
    relative > 1
      ? ` — about ${Math.round(relative)}× the data of 1080p, and correspondingly more heat.`
      : relative < 1
        ? ' — less data and less heat than 1080p.'
        : '.';
  return `About ${gbPerHour.toFixed(1)} GB per hour of recording${comparison}`;
};

const formatBufferSize = (bytes: number) => {
  const mb = bytes / 1_000_000;
  if (mb >= 1000) return `~${(mb / 1000).toFixed(1)} GB`;
  return `~${mb >= 100 ? Math.round(mb / 10) * 10 : Math.max(1, Math.round(mb))} MB`;
};

/**
 * Why the speed field is blank, in the driver's words.
 *
 * Only the causes the user can do something about get a line. `noFix` and `ok`
 * deliberately say nothing: a receiver that has not locked yet resolves itself
 * within half a minute, and a note that appears and disappears on its own would
 * read as a fault rather than as normal cold-start behaviour.
 */
const LOCATION_NOTES: Partial<Record<LocationStatus, string>> = {
  denied: 'Location access is off — the stamp will show ‑‑ instead of a speed.',
  coarseOnly:
    'Approximate location cannot measure speed. Switch to precise location to burn a speed in.',
};

/**
 * Settings.
 *
 * Two groups, because two settings genuinely change what gets recorded: which
 * camera, and at what tier. Both are read from the same `useRecorder` the
 * recorder screen uses, so a change here is already applied by the time the
 * back arrow is pressed — there is no Save button and nothing to discard.
 */
export default function SettingsScreen({ onBack }: { onBack: () => void }) {
  // No preview: this screen shows no camera feed, and holding the session open
  // behind it would be battery spent on a picture nobody can see.
  const { config, capabilities, applyConfig, isRecording } = useRecorder({ preview: false });

  const qualities = capabilities.qualities[config.cameraMode];
  // Fall back to the full ladder rather than rendering an empty group: a mode
  // that reports no tiers is a probe that failed, and an empty box tells the
  // user nothing while a full one still lets them record.
  const tiers = qualities.length > 0 ? qualities : QUALITY_LADDER;

  /**
   * Only worth saying when the cap is real. On a phone whose single-camera
   * ceiling is 720p anyway, "both cameras are limited to 720p" is noise.
   */
  const dualCap =
    config.cameraMode === 'both' &&
    capabilities.qualities.both.length > 0 &&
    capabilities.qualities.both.length < capabilities.qualities.back.length
      ? capabilities.qualities.both[capabilities.qualities.both.length - 1]
      : null;

  const selectedBuffer = nearestBufferDuration(config.bufferDurationSec);

  /**
   * Re-read whenever the toggle changes, which is the only moment on this
   * screen that can turn a permission problem into a visible one. Synchronous
   * and side-effect free on both platforms — it never raises a dialog.
   */
  const locationNote = useMemo(
    () => (config.locationTaggingEnabled ? LOCATION_NOTES[LoopcamRecorder.getLocationStatus()] : undefined),
    [config.locationTaggingEnabled]
  );

  return (
    <SafeAreaView style={styles.root}>
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back to camera"
          onPress={onBack}
          style={({ pressed }) => [styles.back, pressed && styles.pressed]}>
          <Text style={styles.backGlyph}>‹</Text>
        </Pressable>
        <View style={styles.headerText}>
          <Text style={styles.eyebrow}>Configure</Text>
          <Text style={styles.title}>Settings</Text>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        <Text style={styles.section}>Camera</Text>
        <View style={styles.group} accessibilityRole="radiogroup">
          {MODES.map((mode, index) => {
            const supported = capabilities.modes.includes(mode);
            return (
              <SettingRow
                key={mode}
                first={index === 0}
                label={CAMERA_MODE_LABELS[mode]}
                note={supported ? undefined : CAMERA_MODE_UNAVAILABLE[mode]}
                selected={config.cameraMode === mode}
                disabled={!supported || isRecording}
                onPress={() => applyConfig({ cameraMode: mode })}
              />
            );
          })}
        </View>
        <Text style={styles.footnote}>
          {isRecording
            ? 'Stop recording to change the camera.'
            : 'Applies the next time you press Play.'}
        </Text>

        <Text style={styles.section}>Quality</Text>
        <View style={styles.group} accessibilityRole="radiogroup">
          {tiers.map((tier, index) => (
            <SettingRow
              key={tier}
              first={index === 0}
              label={tier}
              // Android's lowest *named* CameraX tier is SD (480p).
              // `Quality.LOWEST` resolves to 176x144 on some hardware, which is
              // unusable as evidence, so 360p maps to SD and says so rather
              // than gambling the buffer on whatever "lowest" means here.
              note={
                tier === '360p' && Platform.OS === 'android'
                  ? 'Records at 480p — Android has no lower tier.'
                  : undefined
              }
              selected={config.quality === tier}
              disabled={isRecording}
              onPress={() => applyConfig({ quality: tier })}
            />
          ))}
        </View>
        {dualCap ? (
          <Text style={styles.footnote}>
            Both cameras are limited to {dualCap} on this phone.
          </Text>
        ) : null}
        {/* Deliberately a data rate rather than a battery figure. The two are
            related — the encoder and the flash both cost more per megabit — but
            only the data rate is something this app actually knows. A "% per
            hour" here would be a guess wearing a number's clothes, and the one
            place a user would reasonably trust it. */}
        <Text style={styles.footnote}>
          {tierNote(config.quality)}
        </Text>

        <Text style={styles.section}>Loop length</Text>
        <View style={styles.group} accessibilityRole="radiogroup">
          {BUFFER_DURATION_OPTIONS.map(({ sec, label }, index) => (
            <SettingRow
              key={sec}
              first={index === 0}
              label={label}
              // Priced at the tier currently selected above, so switching from
              // 1080p to 4K visibly re-prices every row rather than leaving a
              // stale estimate that under-reports by a factor of four.
              note={formatBufferSize(estimatedBufferBytes({ ...config, bufferDurationSec: sec }))}
              selected={selectedBuffer === sec}
              onPress={() => applyConfig({ bufferDurationSec: sec })}
            />
          ))}
        </View>
        {/* Not disabled while recording, unlike camera and quality: resizing the
            ring is not a capture-session rebuild — native re-caps the buffer in
            place and deletes whatever no longer fits. */}
        <Text style={styles.footnote}>
          How much of the road behind you is kept. Save writes out the whole loop, so this is also
          how long a saved clip is. Applies immediately — shortening it drops footage older than the
          new window right away.
        </Text>

        <Text style={styles.section}>GPS speed</Text>
        <View style={styles.group}>
          <SettingSwitch
            first
            label="Record speed and position"
            note={locationNote}
            value={config.locationTaggingEnabled}
            onValueChange={(locationTaggingEnabled) => applyConfig({ locationTaggingEnabled })}
          />
          {/* Nested rather than a separate group: the unit is meaningless with
              the switch off, and hiding it entirely would make the group jump
              in height every time the switch is flipped. */}
          {SPEED_UNITS.map(({ value, label }) => (
            <SettingRow
              key={value}
              label={label}
              selected={config.speedUnit === value}
              disabled={!config.locationTaggingEnabled}
              onPress={() => applyConfig({ speedUnit: value })}
            />
          ))}
        </View>
        {/* Unlike the camera and quality rows, neither of these is disabled
            while recording: they change what the next frame draws and nothing
            about the capture session, so there is nothing to rebuild. */}
        <Text style={styles.footnote}>
          The speed is burned into saved footage next to the clock, and written to a JSON file
          beside each clip. Nothing leaves your phone. Applies immediately, even while recording.
        </Text>

        <Text style={styles.section}>Power</Text>
        <View style={styles.group}>
          {/* The screen is the most expensive part of a recording session — more
              than the camera, the encoder and the receiver together — so this is
              the setting that decides how hot the phone gets on a long drive. */}
          {DIM_DELAYS.map(({ sec, label }, index) => (
            <SettingRow
              key={sec}
              first={index === 0}
              label={label}
              selected={config.screenDimAfterSec === sec}
              onPress={() => applyConfig({ screenDimAfterSec: sec })}
            />
          ))}
          <SettingSwitch
            label="Lower quality when hot"
            note={
              "A phone on a windscreen in the sun will throttle itself. This steps the recording " +
              "down a level instead of waiting for the system to shut the camera off."
            }
            value={config.thermalAutoDegrade}
            onValueChange={(thermalAutoDegrade) => applyConfig({ thermalAutoDegrade })}
          />
        </View>
        <Text style={styles.footnote}>
          Dimming never stops the recording — the buffer keeps running with the screen dark, and a
          tap anywhere brings it back.
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.void },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingBottom: 20,
    paddingTop: STATUS_BAR_INSET + 12,
  },
  back: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.hairlineStrong,
  },
  backGlyph: { color: colors.text, fontSize: 24, lineHeight: 26, marginTop: -3, marginLeft: -2 },
  headerText: { gap: 2 },
  eyebrow: { ...legend, color: colors.textFaint },
  title: { color: colors.text, fontSize: 30, fontWeight: '700', letterSpacing: -0.8 },

  body: { paddingHorizontal: 16, paddingBottom: 40 },
  section: { ...legend, color: colors.textFaint, marginTop: 12, marginBottom: 10 },
  /** Opaque panel, not glass: there is no camera feed behind this screen. */
  group: {
    borderRadius: radius.md,
    backgroundColor: colors.panel,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.hairline,
    overflow: 'hidden',
  },
  footnote: { color: colors.textDim, fontSize: 12, lineHeight: 17, marginTop: 10 },
  pressed: { opacity: 0.55 },
});
