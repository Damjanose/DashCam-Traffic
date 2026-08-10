import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import {
  Pressable,
  SafeAreaView,
  StatusBar as RNStatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';

/**
 * The activity is edge-to-edge, and RN's SafeAreaView does not inset on
 * Android, so anything at the top of the screen lands under the system clock
 * and battery icons unless it is pushed down by hand.
 */
export const STATUS_BAR_INSET = RNStatusBar.currentHeight ?? 0;

import { LoopcamRecorderView } from '../../modules/loopcam-recorder';
import { useDrivingDim } from '../hooks/useDrivingDim';
import { useRecorder } from '../hooks/useRecorder';
import { colors, legend, mono, radius } from '../theme';

const formatDuration = (seconds: number) => {
  const total = Math.floor(seconds);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

/**
 * Shutter geometry, from the stock camera apps: an outer ring that never moves
 * and an inner shape that carries the state. Oversized for a phone — this one
 * is pressed at arm's length, on a bracket, without looking straight at it.
 */
const SHUTTER = 84;
const SHUTTER_CORE = SHUTTER - 20;
/** The flanking slots. Equal widths are what centre the shutter. */
const SLOT = 62;

/**
 * The driving screen: mounted on a dashboard holder, glanced at, not read.
 * Everything is sized for a single glance at arm's length — no small text, no
 * controls that need aim.
 */
export default function RecorderScreen({
  onOpenSaved,
  onOpenSettings,
}: {
  onOpenSaved: () => void;
  onOpenSettings: () => void;
}) {
  const {
    status,
    isRecording,
    lastSaved,
    error,
    storageWarning,
    busy,
    play,
    stop,
    save,
    config,
    setReadoutsVisible,
  } =
    useRecorder();

  /**
   * Driving mode. The screen is the most expensive thing in a recording session
   * by some margin — more than the camera, the encoder and the GPS combined —
   * and after the phone is seated in its bracket nobody looks at it again until
   * something has happened.
   */
  const { dimmed, wake } = useDrivingDim(isRecording, config.screenDimAfterSec);

  // A blacked-out screen has no readouts to keep current, so the extrapolation
  // ticker can stop with it. Fed back rather than passed in because the dim is
  // derived from `isRecording`, which comes out of the hook being told — the
  // two cannot both be arguments to each other.
  useEffect(() => {
    setReadoutsVisible(!dimmed);
  }, [dimmed, setReadoutsVisible]);

  return (
    // Every touch on the screen wakes it, including ones that land on a
    // control: the responder is *declined* (`false`), so this sees the gesture
    // on the way down and then lets the shutter or the Save button have it.
    // Waking from the controls' own handlers instead would have put the wake
    // behind the very buttons a driver reaches for first.
    <View
      style={styles.root}
      onStartShouldSetResponderCapture={() => {
        wake();
        return false;
      }}>
      <StatusBar style="light" hidden={dimmed} />
      {/* Unmounted rather than covered while dimmed. The preview is a live
          camera stream: on Android dropping the view releases the surface
          provider so CameraX stops feeding it, and on iOS it tears down the
          preview layer. Left mounted behind an opaque rectangle it would go on
          costing GPU and bandwidth for pixels behind a black view — which is
          most of what this mode exists to avoid. The recording's own use case
          is untouched either way; the view has never owned it (§3.1). */}
      {/* Fit, not fill. The app records 16:9 and phones are taller than that,
          so filling the screen crops roughly a tenth off each side of the
          picture — including the corner the front camera's inset lives in,
          which came out jammed against the edge and half cut off. Letterboxed,
          the viewfinder is the frame the file will have, which is the whole
          point of framing a shot before a crash rather than after. */}
      {!dimmed && (
        <LoopcamRecorderView style={StyleSheet.absoluteFill} resizeMode="contain" />
      )}

      {dimmed && (
        <View
          accessibilityRole="button"
          accessibilityLabel="Screen dimmed to save battery. Recording is still running — tap anywhere to wake."
          style={styles.blackout}>
          {/* One dim dot, so a black screen is distinguishable from a phone
              that has died — the question a driver glancing over actually has.
              Nothing else: every lit pixel is the cost this mode exists to
              avoid. The wake tap is the whole surface, handled above, so there
              is no target here that needs to stay findable. */}
          <View style={styles.blackoutDot} />
        </View>
      )}

      {!dimmed && (
      <SafeAreaView style={styles.overlay}>
        {/* No panel: the dot and the clock carry the state, so a card behind
            them would only cover road. The word "Standby" said nothing the
            unlit dot and the 00:00 clock do not. */}
        <View style={styles.header}>
          <View style={styles.headerRow}>
            <View style={styles.state}>
              <View style={[styles.dot, isRecording && styles.dotLive]} />
              <Text style={styles.elapsed}>{formatDuration(status.elapsedSec)}</Text>
            </View>

            {/* Reachable mid-drive on purpose: browsing saved clips never
                interrupts the buffer. */}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Saved clips"
              onPress={onOpenSaved}
              style={({ pressed }) => [styles.savedLink, pressed && styles.buttonPressed]}>
              <Text style={styles.savedLinkLabel}>Saved</Text>
              <Text style={styles.savedLinkChevron}>›</Text>
            </Pressable>
            {/* Icon-only: settings are a rare, parked-car errand, so it takes
                the smallest target on the HUD rather than a labelled one. */}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Settings"
              onPress={onOpenSettings}
              hitSlop={8}
              style={({ pressed }) => [styles.iconButton, pressed && styles.buttonPressed]}>
              <Text style={styles.iconGlyph}>⚙</Text>
            </Pressable>
          </View>
        </View>

        <View style={styles.footer}>
          {/* One slot, so a failure is never buried under a success. A storage
              sweep outranks the save that triggered it: the clip did save, but
              the part the user needs to know is that older ones just went. */}
          {(error || storageWarning || lastSaved) && (
            <View
              style={[styles.toast, error || storageWarning ? styles.toastError : styles.toastOk]}>
              <Text
                style={[
                  styles.toastLabel,
                  error || storageWarning ? styles.toastLabelError : styles.toastLabelOk,
                ]}>
                {/* The clip id is filename plumbing, not news — mid-drive the
                    only thing worth reading is that the save landed. */}
                {error ?? storageWarning ?? 'Saved ✓'}
              </Text>
            </View>
          )}

          {/* Stock-camera control bar: one shutter on the centre line, one
              secondary action orbiting it. The empty left slot is deliberate —
              it is what keeps the shutter under the thumb's centre of travel. */}
          <View style={styles.controls}>
            <View style={styles.slot} />

            {/* Start and stop are the same button, as on every camera: the two
                actions are mutually exclusive states of one recording toggle,
                so a second button could only ever be the disabled one. */}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={isRecording ? 'Stop recording' : 'Start recording'}
              accessibilityState={{ disabled: busy }}
              disabled={busy}
              onPress={isRecording ? stop : play}
              hitSlop={12}
              style={({ pressed }) => [
                styles.shutter,
                busy && styles.buttonDisabled,
                pressed && styles.shutterPressed,
              ]}>
              {/* Filled circle at rest, square while running — the shape is the
                  state readout, legible without reading the word "Rec". */}
              <View style={[styles.shutterCore, isRecording && styles.shutterCoreLive]} />
            </Pressable>

            {/* Save only exists while there is something to save — with an empty
                buffer the button is not merely inert, it is meaningless, and a
                permanently greyed control on a three-item bar reads as broken.
                The slot stays behind it so the shutter never shifts. */}
            {isRecording ? (
              /* Save keeps recording — deliberately not a stop-then-save (§2.3). */
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Save the last few minutes"
                accessibilityState={{ disabled: busy }}
                disabled={busy}
                onPress={save}
                hitSlop={12}
                style={({ pressed }) => [
                  styles.slot,
                  styles.save,
                  busy && styles.buttonDisabled,
                  pressed && styles.buttonPressed,
                ]}>
                <Text style={styles.saveLabel}>Save</Text>
              </Pressable>
            ) : (
              <View style={styles.slot} />
            )}
          </View>
        </View>
      </SafeAreaView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.void },
  overlay: { flex: 1, justifyContent: 'space-between' },

  /**
   * Pure black, not `colors.void`. On OLED a true black pixel is an unlit one,
   * and the near-black the rest of the UI uses is not — which is the entire
   * saving on the panels this matters most on.
   */
  blackout: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: '#000',
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** Dim red at a third opacity: readable in a dark car, negligible lit area. */
  blackoutDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: 'rgba(255, 64, 64, 0.35)',
  },

  header: { paddingHorizontal: 16, paddingTop: STATUS_BAR_INSET + 16 },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  /**
   * The clock keeps its own glass behind it — the readouts float over the feed
   * now, and a bright sky would otherwise swallow the one number that matters.
   */
  state: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.hairline,
    backgroundColor: colors.glass,
  },
  dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.textFaint },
  dotLive: {
    backgroundColor: colors.live,
    shadowColor: colors.live,
    shadowOpacity: 1,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 0 },
    elevation: 4,
  },
  savedLink: {
    marginLeft: 'auto',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.hairlineStrong,
  },
  savedLinkLabel: { ...legend, color: colors.text },
  savedLinkChevron: { color: colors.textDim, fontSize: 16, marginTop: -2 },

  /** Square-ish pill, same height as the Saved link so the row reads as one. */
  iconButton: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.hairlineStrong,
  },
  iconGlyph: { color: colors.text, fontSize: 17, lineHeight: 20 },

  elapsed: {
    color: colors.text,
    fontFamily: mono,
    fontSize: 30,
    lineHeight: 34,
    letterSpacing: -0.5,
    fontVariant: ['tabular-nums'],
  },

  /**
   * The bottom inset carries the shutter and Save clear of the screen edge.
   *
   * Raised from 24: on a dash mount the phone sits low and tilted back, so the
   * bottom of the screen is the hardest part to reach and the easiest to catch
   * a gesture bar with. The toast rides up with the controls, which is right —
   * it is a label for them.
   */
  footer: { paddingHorizontal: 16, paddingBottom: 44, gap: 12 },
  toast: {
    alignSelf: 'center',
    paddingVertical: 8,
    paddingHorizontal: 16,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    backgroundColor: colors.glass,
  },
  toastError: { borderColor: 'rgba(255,59,47,0.5)' },
  toastOk: { borderColor: 'rgba(255,176,32,0.5)' },
  toastLabel: { fontSize: 13, letterSpacing: 0.2 },
  toastLabelError: { color: colors.danger },
  toastLabelOk: { color: colors.accent },

  controls: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 8,
    paddingTop: 4,
  },
  /** Side slots are equal width so the shutter sits on the screen's centre line. */
  slot: { width: SLOT, height: SLOT, alignItems: 'center', justifyContent: 'center' },

  /** The ring: untouched by state, so the target never moves or changes size. */
  shutter: {
    width: SHUTTER,
    height: SHUTTER,
    borderRadius: SHUTTER / 2,
    borderWidth: 4,
    borderColor: colors.text,
    alignItems: 'center',
    justifyContent: 'center',
  },
  shutterPressed: { opacity: 0.7 },
  shutterCore: {
    width: SHUTTER_CORE,
    height: SHUTTER_CORE,
    borderRadius: SHUTTER_CORE / 2,
    backgroundColor: colors.live,
  },
  shutterCoreLive: {
    width: SHUTTER_CORE * 0.46,
    height: SHUTTER_CORE * 0.46,
    borderRadius: radius.sm,
  },

  /** The one filled, coloured element on the screen — the reason the app exists. */
  save: {
    borderRadius: SLOT / 2,
    backgroundColor: colors.accent,
    shadowColor: colors.accent,
    shadowOpacity: 0.45,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  saveLabel: { ...legend, fontSize: 12, color: colors.onAccent },

  buttonPressed: { opacity: 0.6 },
  buttonDisabled: { opacity: 0.3 },
});
