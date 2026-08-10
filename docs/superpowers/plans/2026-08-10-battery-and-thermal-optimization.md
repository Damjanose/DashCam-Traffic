# Battery & Thermal Optimization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut LoopCam's per-hour battery draw and sustained skin temperature during long drives, without changing what a saved clip contains, and add graceful degradation so a hot phone steps down instead of the OS killing the camera.

**Architecture:** Five independent levers, in descending order of measured impact: (1) stop lighting a 1.5–3 W display for the whole trip; (2) stop the iOS per-frame Core Image round trip through 32-bit RGB; (3) stop running a no-op GPU overlay pass on Android; (4) stop the JS runtime ticking while nobody is looking; (5) react to `thermalState` / battery level instead of ignoring them. Every change is verified against a fixed measurement protocol established in Phase 0 — an "optimization" with no before/after number is not a finding.

**Tech Stack:** Expo SDK 57 / React Native 0.86, Swift + AVFoundation + Core Image (iOS), Kotlin + CameraX 1.4.2 (Android), `expo-brightness`, Jest via `jest-expo`.

---

## Background: what the profiling found

Read this before touching anything. Estimates are for a modern phone recording 1080p30, back camera only.

| Draw | Power | Where |
|---|---|---|
| Display, auto-brightness in a sunlit car | **1.5–3.0 W** | `ios/LoopcamRecorderModule.swift:128` |
| Camera + ISP + hardware encoder | 0.9–1.5 W | unavoidable, this is the product |
| iOS per-frame Core Image composite | **+0.3–0.6 W** | `ios/SegmentRecorder.swift:707-711`, `:610` |
| Android no-op preview overlay pass | +0.1–0.25 W | `CameraXSegmentRecorder.kt:157-158` |
| GNSS, 1 Hz, high accuracy | 0.03–0.08 W | `LocationTracker` (both) — keep, it is load-bearing |
| JS ticker at 4 Hz + React re-render | 0.02–0.05 W | `src/hooks/useRecorder.ts:23` |
| Microphone + AAC | **0.01–0.03 W** | not worth removing — see below |

**Do not remove the microphone.** It is under 1% of the load, and on iOS the active `AVAudioSession` (`ios/SegmentRecorder.swift:251-254`) plus the `audio` entry in `UIBackgroundModes` is one of only two things keeping the app alive once the screen locks. The other is `allowsBackgroundLocationUpdates` (`ios/LocationTracker.swift:127`). With both audio and location tagging off, iOS suspends the app on lock and the buffer dies silently. Phase 1 encodes that rule explicitly rather than papering over it with a permanently-on screen.

**Two settings are dead config.** `autoStopBatteryPercent` and `impactDetectionEnabled` are persisted by both `ConfigStore`s and read by nothing — there is no battery monitor and no accelerometer anywhere in the module. Phase 5 implements the battery one (it is a power feature and belongs here). Impact detection is out of scope for this plan.

---

## File Structure

**Created**

- `docs/benchmarks/battery-protocol.md` — the measurement protocol every phase is verified against.
- `scripts/bench-android.sh` — one-command Android battery/thermal sample.
- `src/lib/screenDim.ts` — pure dim-state reducer. No React, no native, fully unit-testable.
- `src/lib/__tests__/screenDim.test.ts` — its tests.
- `src/hooks/useDrivingDim.ts` — wires the reducer to `expo-brightness`, `AppState`, and a wake tap.
- `modules/loopcam-recorder/android/src/main/java/expo/modules/loopcamrecorder/ThermalMonitor.kt`
- `modules/loopcam-recorder/ios/ThermalMonitor.swift`
- `modules/loopcam-recorder/android/src/main/java/expo/modules/loopcamrecorder/BatteryMonitor.kt`
- `modules/loopcam-recorder/ios/BatteryMonitor.swift`

**Modified**

- `src/screens/RecorderScreen.tsx` — dim overlay, viewfinder detach while dimmed.
- `src/hooks/useRecorder.ts` — pause the ticker when not visible; surface thermal state.
- `src/screens/SettingsScreen.tsx` — power group.
- `modules/loopcam-recorder/src/LoopcamRecorder.types.ts` / `config.ts` / `LoopcamRecorderModule.ts` — new config fields + `onThermalChange` event.
- `modules/loopcam-recorder/ios/LoopcamRecorderModule.swift:125-140,285` — conditional idle timer.
- `modules/loopcam-recorder/ios/WatermarkRenderer.swift:29` — `CIContext` options.
- `modules/loopcam-recorder/ios/SegmentRecorder.swift:605-620,700-712` — NV12 destination pool.
- `modules/loopcam-recorder/android/.../CameraXSegmentRecorder.kt:120-158` — conditional preview overlay, encoder bitrate.
- `modules/loopcam-recorder/android/.../WatermarkOverlay.kt:200-250` — per-frame allocation hoist.
- Both `ConfigStore`s and `RecorderTypes` — persist the new fields.

---

## Phase 0 — Measurement harness

Nothing in this plan may be claimed as an improvement without a before/after from this protocol. Phases 1–5 are independent after this one and can be reordered, but none of them may be *merged* without its number.

### Task 0.1: Write the measurement protocol

**Files:**
- Create: `docs/benchmarks/battery-protocol.md`
- Create: `scripts/bench-android.sh`

- [ ] **Step 1: Write the protocol document**

```markdown
# Battery & thermal measurement protocol

A result is only comparable to another result taken the same way. Fix all of this:

- Same physical device, same OS build, for every run in a comparison.
- Airplane mode ON, Wi-Fi OFF, Bluetooth OFF. (Location still works: GNSS is a
  receiver, it needs no network. This removes cellular, which otherwise swamps
  the signal we are measuring.)
- Screen brightness fixed at 60%, auto-brightness OFF.
- Battery between 80% and 40% at all times — charge curves are non-linear at
  the ends, and a run that crosses 30% is not comparable to one that does not.
- NOT charging. Charging while recording adds 5–10 W of its own heat and makes
  the battery figure meaningless.
- Device at room temperature and idle for 10 minutes before each run.
- Config: 1080p, back camera, 2 min buffer, audio ON, location tagging ON,
  unless the phase under test says otherwise.
- Duration: 20 minutes of recording, phone stationary, camera pointed at a
  static scene. (A static scene understates encoder load versus real driving
  but it is repeatable, which matters more.)

## Recorded per run

| Field | Android | iOS |
|---|---|---|
| Battery % delta | `scripts/bench-android.sh` | Settings → Battery → last hour |
| Battery mAh delta | `dumpsys batterystats` | — |
| Peak skin temp | `scripts/bench-android.sh` | — (use an IR thermometer on the back) |
| Thermal status | `dumpsys thermalservice` | `ProcessInfo.thermalState` via a log line |
| App CPU % | `top -n 1 -o %CPU` | Xcode Debug Navigator |
| GPU / energy | Perfetto trace (optional) | Instruments → Energy Log |

Record every run in `docs/benchmarks/results.md` as one row: date, commit SHA,
device, phase, battery % delta, peak temp, notes.

## The iOS energy run

Xcode → Product → Profile → Energy Log, or the Debug Navigator's Energy Impact
gauge with the app attached. Attach *before* pressing Play and leave it for the
full 20 minutes. Screenshot the gauge; the "Overhead" and "GPU" bands are the
two Phase 2 moves.
```

- [ ] **Step 2: Write the Android sampler**

```bash
#!/usr/bin/env bash
# Samples battery and thermal state during a recording run.
# Usage: scripts/bench-android.sh <label> <minutes>
set -euo pipefail

LABEL="${1:?usage: bench-android.sh <label> <minutes>}"
MINUTES="${2:-20}"
OUT="docs/benchmarks/raw/${LABEL}-$(date +%Y%m%d-%H%M%S).tsv"
mkdir -p "$(dirname "$OUT")"

# Reset the accounting so the mAh figure covers this run and nothing before it.
adb shell dumpsys batterystats --reset >/dev/null

printf 'elapsed_s\tlevel_pct\tcurrent_ua\ttemp_dc\tthermal_status\n' | tee "$OUT"

END=$(( $(date +%s) + MINUTES * 60 ))
START=$(date +%s)
while [ "$(date +%s)" -lt "$END" ]; do
  LEVEL=$(adb shell dumpsys battery | awk '/^  level:/ {print $2}')
  # Instantaneous current; negative means discharging on most devices.
  CURRENT=$(adb shell cat /sys/class/power_supply/battery/current_now 2>/dev/null || echo NA)
  # Battery temperature in tenths of a degree C. The best proxy for skin temp
  # that does not need a second instrument.
  TEMP=$(adb shell dumpsys battery | awk '/^  temperature:/ {print $2}')
  THERMAL=$(adb shell dumpsys thermalservice 2>/dev/null \
    | awk -F= '/Thermal Status/ {print $2; exit}' || echo NA)
  printf '%s\t%s\t%s\t%s\t%s\n' \
    "$(( $(date +%s) - START ))" "$LEVEL" "$CURRENT" "$TEMP" "$THERMAL" | tee -a "$OUT"
  sleep 30
done

echo "--- batterystats for this run ---" | tee -a "$OUT"
adb shell dumpsys batterystats | grep -iE "loopcam|Estimated power|Camera:|Gps:" | tee -a "$OUT"
echo "Wrote $OUT"
```

- [ ] **Step 3: Verify the sampler runs**

Run: `chmod +x scripts/bench-android.sh && ./scripts/bench-android.sh smoke 1`
Expected: a TSV with 2 rows of real numbers, and `Wrote docs/benchmarks/raw/smoke-….tsv`. If `current_now` reads `NA`, note the device in the protocol — some vendors path it differently, and the `%` delta alone is still usable.

- [ ] **Step 4: Take the baseline**

Run a full 20-minute Android run on `main` and a full iOS Energy Log run. Record both in `docs/benchmarks/results.md` with the current commit SHA and the label `baseline`.

- [ ] **Step 5: Commit**

```bash
git add docs/benchmarks scripts/bench-android.sh
git commit -m "chore: add battery and thermal measurement protocol with baseline"
```

---

## Phase 1 — Screen power (the largest single lever)

Two separate changes, both about the display: stop pinning the screen awake when it does not have to be (iOS), and black the screen out during a drive on both platforms.

### Task 1.1: Set up the JS test runner

There is currently no JS test runner in this project, and Phase 1 introduces the first piece of pure logic worth testing.

**Files:**
- Modify: `package.json`

- [ ] **Step 1: Install**

Run: `npx expo install jest-expo jest @types/jest --dev`

- [ ] **Step 2: Add the preset and script to `package.json`**

```json
{
  "scripts": {
    "test": "jest"
  },
  "jest": {
    "preset": "jest-expo"
  }
}
```

Note: the Expo docs give `"test": "jest --watchAll"`. Use plain `jest` — this project's tests will be run by agents and by CI, where a watcher never exits.

- [ ] **Step 3: Verify the runner starts**

Run: `pnpm test`
Expected: `No tests found` — the runner boots and finds zero specs. Any other error is a setup problem, fix it before continuing.

- [ ] **Step 4: Commit**

```bash
git add package.json pnpm-lock.yaml
git commit -m "chore: add jest-expo test runner"
```

### Task 1.2: The dim-state reducer (pure logic, TDD)

**Files:**
- Create: `src/lib/screenDim.ts`
- Test: `src/lib/__tests__/screenDim.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
import {
  DIM_AFTER_MS,
  initialDimState,
  nextDimState,
  type DimState,
} from '../screenDim';

const at = (ms: number): DimState => ({ dimmed: false, lastInteractionMs: ms });

describe('nextDimState', () => {
  it('stays lit until the idle window elapses', () => {
    const state = nextDimState(at(0), { type: 'tick' }, DIM_AFTER_MS - 1);
    expect(state.dimmed).toBe(false);
  });

  it('dims once the idle window elapses', () => {
    const state = nextDimState(at(0), { type: 'tick' }, DIM_AFTER_MS);
    expect(state.dimmed).toBe(true);
  });

  it('wakes on interaction and restarts the window', () => {
    const dimmed = nextDimState(at(0), { type: 'tick' }, DIM_AFTER_MS);
    const woken = nextDimState(dimmed, { type: 'interaction' }, 60_000);
    expect(woken.dimmed).toBe(false);
    expect(woken.lastInteractionMs).toBe(60_000);
    // And does not immediately re-dim on the next tick.
    expect(nextDimState(woken, { type: 'tick' }, 60_001).dimmed).toBe(false);
  });

  it('never dims while not recording', () => {
    // Standby is where the phone is being seated in its bracket — the moment
    // the viewfinder matters most. Only a running buffer earns a dark screen.
    const state = nextDimState(initialDimState(0), { type: 'recordingStopped' }, DIM_AFTER_MS * 3);
    expect(state.dimmed).toBe(false);
  });

  it('wakes when the app returns to the foreground', () => {
    // Restoring brightness is the caller's job, but the state has to agree:
    // coming back to a black screen the user cannot tap through reads as a
    // frozen app.
    const dimmed = nextDimState(at(0), { type: 'tick' }, DIM_AFTER_MS);
    expect(nextDimState(dimmed, { type: 'foreground' }, 99_000).dimmed).toBe(false);
  });

  it('is idempotent once dimmed', () => {
    const once = nextDimState(at(0), { type: 'tick' }, DIM_AFTER_MS);
    const twice = nextDimState(once, { type: 'tick' }, DIM_AFTER_MS + 5_000);
    expect(twice).toEqual(once);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm test src/lib/__tests__/screenDim.test.ts`
Expected: FAIL — `Cannot find module '../screenDim'`.

- [ ] **Step 3: Write the implementation**

```ts
/**
 * When the driving screen goes dark, as a pure function of time and taps.
 *
 * The display is the single largest consumer in a recording session — 1.5–3 W
 * with auto-brightness in a sunlit car, against roughly 1 W for the entire
 * capture and encode pipeline. A dashcam's screen is looked at twice: once when
 * the phone is seated in the bracket, once when something has happened. The
 * hour in between is the whole optimization.
 *
 * Pure and React-free so the timing rules can be tested without a device;
 * `useDrivingDim` owns every side effect.
 */

/** How long without a tap before the screen goes dark. */
export const DIM_AFTER_MS = 20_000;

/**
 * Screen brightness while dimmed. Zero rather than "low": on OLED a black frame
 * at zero brightness draws near nothing, and the wake tap is the whole surface,
 * so there is no target to aim at that needs to stay visible.
 */
export const DIM_BRIGHTNESS = 0;

export interface DimState {
  dimmed: boolean;
  /** Wall clock of the last wake event, in ms. */
  lastInteractionMs: number;
}

export type DimEvent =
  | { type: 'tick' }
  | { type: 'interaction' }
  /** The buffer stopped: standby is always lit. */
  | { type: 'recordingStopped' }
  /** The app came back from the background. */
  | { type: 'foreground' };

export const initialDimState = (nowMs: number): DimState => ({
  dimmed: false,
  lastInteractionMs: nowMs,
});

export function nextDimState(state: DimState, event: DimEvent, nowMs: number): DimState {
  switch (event.type) {
    case 'interaction':
    case 'foreground':
    case 'recordingStopped':
      // Identity when already lit, so callers can dispatch freely without
      // forcing a re-render on every touch.
      return state.dimmed || state.lastInteractionMs !== nowMs
        ? { dimmed: false, lastInteractionMs: nowMs }
        : state;
    case 'tick': {
      const dimmed = nowMs - state.lastInteractionMs >= DIM_AFTER_MS;
      return dimmed === state.dimmed ? state : { ...state, dimmed };
    }
  }
}
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm test src/lib/__tests__/screenDim.test.ts`
Expected: PASS, 6 tests.

Note: the `recordingStopped` test passes because `initialDimState` starts undimmed and the event resets. The caller must also never dispatch `tick` while stopped — Task 1.3 enforces that.

- [ ] **Step 5: Commit**

```bash
git add src/lib/screenDim.ts src/lib/__tests__/screenDim.test.ts
git commit -m "feat: add pure dim-state reducer for driving mode"
```

### Task 1.3: Wire the dim to the screen

**Files:**
- Create: `src/hooks/useDrivingDim.ts`
- Modify: `src/screens/RecorderScreen.tsx`
- Modify: `app.json` — only if step 1 shows a permission is needed

- [ ] **Step 1: Install expo-brightness and check the Android permission**

Run: `npx expo install expo-brightness`

Then confirm whether `setBrightnessAsync` alone raises a `WRITE_SETTINGS` prompt on Android. The SDK 57 docs list `WRITE_SETTINGS` under the module's permissions, but it is the `setSystemBrightnessAsync` family that needs it — `setBrightnessAsync` is documented as changing the current activity's brightness. Verify empirically on a device before adding anything to `app.json`: a dashcam that raises a system-settings permission dialog on first launch will lose users at exactly the wrong moment. **If it does turn out to need `WRITE_SETTINGS`, do not add it** — fall back to the opaque black overlay alone, which on OLED still removes most of the panel draw, and note the reduced saving in the results table.

- [ ] **Step 2: Write the hook**

```ts
import { useCallback, useEffect, useReducer, useRef } from 'react';
import { AppState } from 'react-native';
import * as Brightness from 'expo-brightness';

import {
  DIM_BRIGHTNESS,
  initialDimState,
  nextDimState,
  type DimEvent,
} from '../lib/screenDim';

/**
 * How often idleness is re-checked. Coarse on purpose: this ticker exists only
 * to notice a 20-second timeout, and one that ran at the readout's rate would
 * put back most of the JS wakeups Phase 4 removes.
 */
const IDLE_POLL_MS = 2_000;

/**
 * Driving mode: the screen goes black after a spell without a tap, and comes
 * back on the next one. Recording is never touched.
 *
 * `Brightness.setBrightnessAsync` is app-scoped on both platforms — on Android
 * it sets the activity window's brightness, and on iOS it sets
 * `UIScreen.main.brightness`. iOS is the one that needs care: that value is
 * global and survives the app, so the original is captured before the first dim
 * and restored on wake, on background, and on unmount. A crash while dimmed
 * would otherwise hand the user a phone at zero brightness.
 */
export function useDrivingDim(isRecording: boolean) {
  const [state, dispatch] = useReducer(
    (current: Parameters<typeof nextDimState>[0], event: DimEvent) =>
      nextDimState(current, event, Date.now()),
    Date.now(),
    initialDimState,
  );

  const originalBrightness = useRef<number | null>(null);

  const wake = useCallback(() => dispatch({ type: 'interaction' }), []);

  // The idle ticker only runs while recording, so a parked phone on the
  // standby screen never dims and never polls.
  useEffect(() => {
    if (!isRecording) {
      dispatch({ type: 'recordingStopped' });
      return;
    }
    dispatch({ type: 'interaction' });
    const id = setInterval(() => dispatch({ type: 'tick' }), IDLE_POLL_MS);
    return () => clearInterval(id);
  }, [isRecording]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') dispatch({ type: 'foreground' });
    });
    return () => subscription.remove();
  }, []);

  // The one side effect: brightness follows `dimmed`.
  useEffect(() => {
    let cancelled = false;

    const restore = async () => {
      const original = originalBrightness.current;
      if (original === null) return;
      originalBrightness.current = null;
      await Brightness.setBrightnessAsync(original);
    };

    const apply = async () => {
      if (state.dimmed) {
        if (originalBrightness.current === null) {
          originalBrightness.current = await Brightness.getBrightnessAsync();
        }
        if (!cancelled) await Brightness.setBrightnessAsync(DIM_BRIGHTNESS);
      } else {
        await restore();
      }
    };

    void apply();
    return () => {
      cancelled = true;
      // Unmount while dimmed — navigating to Settings, say — must not leave the
      // panel dark on a screen that has no wake tap on it.
      void restore();
    };
  }, [state.dimmed]);

  return { dimmed: state.dimmed, wake };
}
```

- [ ] **Step 3: Render the blackout in `RecorderScreen`**

Replace the `LoopcamRecorderView` line (`src/screens/RecorderScreen.tsx:70`) and wrap the tree. The viewfinder is *unmounted* while dimmed, not merely covered: on Android that drops the surface provider so CameraX stops feeding the preview stream, and on iOS it tears down the `AVCaptureVideoPreviewLayer`. A covered-but-live preview keeps paying for pixels behind an opaque rectangle.

```tsx
const { dimmed, wake } = useDrivingDim(isRecording);

return (
  <View style={styles.root} onTouchStart={wake}>
    <StatusBar style="light" hidden={dimmed} />
    {!dimmed && (
      <LoopcamRecorderView style={StyleSheet.absoluteFill} resizeMode="contain" />
    )}

    {!dimmed && (
      <SafeAreaView style={styles.overlay}>
        {/* … existing header, footer and shutter, unchanged … */}
      </SafeAreaView>
    )}

    {dimmed && (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Wake the screen. Recording continues."
        onPress={wake}
        style={styles.blackout}>
        {/* A single dim dot, so a black screen is distinguishable from a dead
            phone at a glance. Nothing else: every lit pixel is the cost this
            whole mode exists to avoid. */}
        <View style={styles.blackoutDot} />
      </Pressable>
    )}
  </View>
);
```

And the styles:

```ts
blackout: {
  ...StyleSheet.absoluteFillObject,
  backgroundColor: '#000',
  alignItems: 'center',
  justifyContent: 'center',
},
/** Dim red, ~8% of full. Enough to read in a dark car, cheap enough not to matter. */
blackoutDot: {
  width: 10,
  height: 10,
  borderRadius: 5,
  backgroundColor: 'rgba(255,64,64,0.35)',
},
```

- [ ] **Step 4: Verify on device**

Run: `pnpm android` (and `pnpm ios`)
Expected, in order: press Play → wait 20 s → screen goes black with a faint dot → wait 60 s → tap → screen returns, elapsed clock has advanced by the full time, buffer is intact → press Save → the clip covers the dark period. **The blackout must never interrupt recording; a clip with a gap is a failed task, not a passing one.**

- [ ] **Step 5: Measure**

Run the Phase 0 protocol on both platforms with the label `phase1-dim`. Expect the largest single delta in this plan. Record it.

- [ ] **Step 6: Commit**

```bash
git add src/lib src/hooks/useDrivingDim.ts src/screens/RecorderScreen.tsx package.json pnpm-lock.yaml
git commit -m "feat: black out the driving screen after 20s idle to cut display power"
```

### Task 1.4: Stop pinning the iOS screen awake when it does not have to be

**Files:**
- Modify: `modules/loopcam-recorder/ios/LoopcamRecorderModule.swift:125-140`, `:285`

`isIdleTimerDisabled` is currently set unconditionally on Play. But recording survives a locked screen whenever a background mode is actually live — either the `AVAudioSession` from `audioEnabled` (`SegmentRecorder.swift:251`) or `allowsBackgroundLocationUpdates` from `locationTaggingEnabled` (`LocationTracker.swift:127`). Only with *both* off does the app get suspended on lock, and only then does the screen have to stay up.

- [ ] **Step 1: Make it conditional**

```swift
/// Whether the app survives the screen locking.
///
/// Two background modes are declared, and each is only live when its feature
/// is on: `audio` needs the `AVAudioSession` the mic input activates, and
/// `location` needs `allowsBackgroundLocationUpdates`, which the tracker only
/// sets when tagging is on. With both off, iOS suspends the process on lock and
/// the buffer stops — so, and only so, the screen is pinned awake.
///
/// This is not the same as driving mode's blackout, which is a JS-side
/// brightness change under a screen that is still technically awake. Both are
/// wanted: this one decides whether the OS may sleep the device at all.
private var survivesLock: Bool {
  let config = controller.currentConfig
  return config.audioEnabled || config.locationTaggingEnabled
}
```

Then in `start()`, replace the unconditional line:

```swift
AsyncFunction("start") { () -> [String: Any] in
  // §5.2 — iOS has no foreground-service equivalent. An active audio session or
  // background location is what buys background time; the awake screen is the
  // fallback for a config that has neither, not the mechanism.
  let pin = !self.survivesLock
  DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = pin }
  self.controller.start()
  LiveActivityBridge.post(LiveActivityBridge.start, self.controller.status)
  return self.controller.status.asDictionary()
}
```

Leave `stop()` (`:138`) and the deinit path (`:285`) as they are — clearing an already-clear flag is harmless, and both must keep clearing it for the pinned case.

- [ ] **Step 2: Re-apply when the config changes mid-recording**

In the `configure` function, after the config is applied, add:

```swift
// Turning audio off mid-drive with location also off would otherwise leave the
// screen free to sleep on a session that can no longer survive it.
if self.controller.status.state != .idle {
  let pin = !self.survivesLock
  DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = pin }
}
```

- [ ] **Step 3: Verify all four combinations on device**

| audio | location | Lock the screen → | Expected |
|---|---|---|---|
| on | on | screen sleeps | recording continues; unlock shows a grown buffer |
| on | off | screen sleeps | recording continues |
| off | on | screen sleeps | recording continues |
| off | off | screen stays lit | recording continues |

Verify "continues" by pressing Save from the Live Activity or after unlocking and confirming the clip's duration covers the locked period. A silent stop here is the worst failure this app can have — do not take the first three rows on trust.

- [ ] **Step 4: Measure and commit**

Label `phase1-idletimer`, config audio ON / location ON, screen allowed to sleep for the full 20 min.

```bash
git add modules/loopcam-recorder/ios/LoopcamRecorderModule.swift
git commit -m "perf(ios): only pin the screen awake when no background mode can carry the session"
```

---

## Phase 2 — The iOS capture pipeline

Every frame currently goes sensor → YUV → `CIImage` → Core Image render → **32-bit BGRA** buffer → VideoToolbox → YUV → encoder. Two full-frame color conversions and a colour-managed render pass that nothing needs. Both go away without changing a single output pixel that matters.

### Task 2.1: Turn off Core Image's colour management

**Files:**
- Modify: `modules/loopcam-recorder/ios/WatermarkRenderer.swift:28-33`

- [ ] **Step 1: Change the context options**

```swift
private init() {
  // Colour management off. Core Image otherwise converts every frame into a
  // working colour space and back out again — two full-frame passes per frame,
  // in the service of colorimetric accuracy that a white-on-charcoal plate
  // composited over untouched camera pixels does not need. With
  // `workingColorSpace` null the source pixels pass through unconverted, which
  // is also the only way the composite is guaranteed not to shift the road's
  // colours at all.
  //
  // Intermediates are not cached because nothing is ever re-rendered: each
  // frame is composited once and discarded, so the cache is pure allocation.
  context = CIContext(options: [
    .useSoftwareRenderer: false,
    .workingColorSpace: NSNull(),
    .cacheIntermediates: false,
    .highQualityDownsample: false,
  ])
  formatter = DateFormatter()
  formatter.locale = Locale(identifier: "en_US_POSIX")
  formatter.dateFormat = WatermarkStyle.pattern
}
```

- [ ] **Step 2: Verify the picture is unchanged**

Record a 30 s clip before and after, same static scene, same lighting. Open both in QuickTime. Expected: the stamp is identical, the picture has no visible colour shift. If the picture shifts, the source is not being passed through — stop and investigate before continuing; a wrong-colour dashcam clip is worse than a hot phone.

- [ ] **Step 3: Commit**

```bash
git add modules/loopcam-recorder/ios/WatermarkRenderer.swift
git commit -m "perf(ios): drop Core Image colour management from the per-frame composite"
```

### Task 2.2: Render into NV12 instead of BGRA

**Files:**
- Modify: `modules/loopcam-recorder/ios/SegmentRecorder.swift:605-620` (the adaptor attributes), `:700-712` (the render call)

`AVCaptureVideoDataOutput` delivers `420YpCbCr8BiPlanar` by default and the H.264 encoder wants the same. Asking the adaptor for `32BGRA` puts a YUV→RGB conversion in front of the composite and an RGB→YUV conversion behind it, for every frame, forever.

- [ ] **Step 1: Change the adaptor's pixel format**

```swift
// NV12, matching both ends of the pipe: the capture output delivers
// 420YpCbCr8BiPlanar and the H.264 encoder consumes it. Asking for 32BGRA here
// — as this did — bought a YUV→RGB conversion on the way in and an RGB→YUV
// conversion on the way out, per frame, to composite a text plate. `CIContext`
// renders straight into a biplanar destination.
var attributes: [String: Any] = [
  kCVPixelBufferPixelFormatTypeKey as String:
    kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
  // Required for the render to land on the GPU rather than round-tripping
  // through the CPU.
  kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
]
```

Leave the width/height block below it exactly as it is.

- [ ] **Step 2: Pass an explicit colour space of nil to the render**

At `:711`, replace the render call:

```swift
// `colorSpace: nil` completes what the context options started: no conversion
// on output either. The overlay was rasterised in the same untagged space.
renderer.context.render(
  overlay.composited(over: composed),
  to: destination,
  bounds: CIImage(cvPixelBuffer: source).extent,
  colorSpace: nil
)
```

- [ ] **Step 3: Verify on device, hard**

Record 60 s at each of 720p, 1080p and 4K, back camera; then 60 s in `both` mode so the PiP path is exercised. For each:

- The file plays in QuickTime and in the in-app `ClipPlayer`.
- The stamp is legible and in the bottom-right of the *displayed* frame.
- In `both` mode the inset is in the top-right and is not colour-shifted.
- No green/magenta cast, no chroma smearing at the plate's edges.

A wrong pixel format here does not error — it produces plausible-looking footage with wrong colour. Look at it.

- [ ] **Step 4: Verify the fallback still works**

Temporarily force `videoAdaptor.pixelBufferPool` to nil (comment the guard's success path) and confirm the untouched `sampleBuffer` is still appended and the clip still plays, unstamped. Revert the temporary change.

- [ ] **Step 5: Measure**

Xcode Energy Log, label `phase2-nv12`. Compare the GPU band against the Phase 0 baseline. Expect a clear reduction; also check the app's CPU %, which pays for the conversions the GPU is not doing.

- [ ] **Step 6: Commit**

```bash
git add modules/loopcam-recorder/ios/SegmentRecorder.swift
git commit -m "perf(ios): composite into NV12 so the frame never leaves YUV"
```

### Task 2.3: Cap the capture frame rate in single-camera mode

**Files:**
- Modify: `modules/loopcam-recorder/ios/SegmentRecorder.swift:275-307` (`configureSingleCamera`)

The dual-camera path clamps the front camera's frame duration (`:413-417`), but the single-camera path sets a preset and accepts whatever the format's default is — which on several devices is 60 fps in good light. Sixty composites and sixty encoded frames per second is double the work for footage no one will ever step through.

- [ ] **Step 1: Clamp after the input is added**

```swift
/// 30 fps, explicitly.
///
/// A preset alone leaves the frame rate to the format's default, which in good
/// light is 60 on several devices — double the composites, double the encoded
/// frames, and double the file, for motion detail that no dashcam use ever
/// reads. Clamped to what the active format will accept, because assigning
/// outside the supported range throws and would take the session down for the
/// sake of a frame rate.
private func clampFrameRate(_ device: AVCaptureDevice) {
  let duration = CMTime(value: 1, timescale: 30)
  guard
    let range = device.activeFormat.videoSupportedFrameRateRanges.first,
    duration >= range.minFrameDuration,
    duration <= range.maxFrameDuration,
    (try? device.lockForConfiguration()) != nil
  else { return }
  defer { device.unlockForConfiguration() }
  device.activeVideoMinFrameDuration = duration
  device.activeVideoMaxFrameDuration = duration
}
```

Call it at the end of `configureSingleCamera`, after `session.addOutput(videoOutput)`.

- [ ] **Step 2: Verify**

Record 20 s and check the result: `ffprobe -v error -select_streams v:0 -show_entries stream=r_frame_rate -of csv=p=0 <clip.mp4>` → expected `30/1`. Play it back and confirm motion looks normal, not stuttery.

- [ ] **Step 3: Measure and commit**

Label `phase2-30fps`, on a device that was previously running at 60.

```bash
git add modules/loopcam-recorder/ios/SegmentRecorder.swift
git commit -m "perf(ios): pin single-camera capture to 30fps"
```

---

## Phase 3 — Android GPU and allocation

### Task 3.1: Stop building a preview overlay that draws nothing

**Files:**
- Modify: `modules/loopcam-recorder/android/src/main/java/expo/modules/loopcamrecorder/CameraXSegmentRecorder.kt:157-158` and the `UseCaseGroup` builder at `:172-180`

`previewWatermark` is built with `showStamp = false` unconditionally. In `back` and `front` modes there is also no `frontFeed`, so the effect clears a surface and draws *nothing* — while still routing the preview stream through the effects pipeline instead of straight to the display, at 30 frames a second, for the whole trip.

- [ ] **Step 1: Make it conditional**

```kotlin
// Only `both` mode has anything to put on the screen: the stamp is
// deliberately absent from every viewfinder, so in the single-camera modes this
// effect cleared a surface and drew nothing — while still pulling the preview
// stream through the effects pipeline rather than letting it go straight to the
// display. Null here means the preview is bound plain, which is what it always
// should have been in those modes.
val previewWatermark = if (mode == CameraMode.BOTH) {
  WatermarkOverlay(WatermarkOverlay.PREVIEW_TARGETS, frontFeed, showStamp = false)
} else {
  null
}
```

- [ ] **Step 2: Guard the group builder and every teardown site**

```kotlin
val group = UseCaseGroup.Builder()
  .setViewPort(recordingViewPort())
  .addUseCase(preview)
  .addUseCase(capture)
  .addEffect(videoWatermark.effect)
  .also { builder -> previewWatermark?.let { builder.addEffect(it.effect) } }
  .build()
```

Then find every site that closes `sessionPreviewWatermark` and confirm it is already null-safe (`?.close()`). Search: `grep -n "sessionPreviewWatermark" modules/loopcam-recorder/android/src/main/java/expo/modules/loopcamrecorder/CameraXSegmentRecorder.kt` — change the field's type to `WatermarkOverlay?` if it is not already nullable, and fix every assignment.

- [ ] **Step 3: Verify all three modes on device**

- `back`: viewfinder is live, no stamp on screen, **saved clip has the stamp**.
- `front`: same, and the preview is still mirrored.
- `both`: viewfinder shows the inset, saved clip has the inset *and* the stamp.

The saved-clip check is the one that matters: this task must not touch the video effect.

- [ ] **Step 4: Measure and commit**

Label `phase3-preview-effect`, `back` mode, screen on for the run (this is a preview-path cost, so it is invisible with driving mode active — run this one with the dim disabled).

```bash
git add modules/loopcam-recorder/android/src/main/java/expo/modules/loopcamrecorder/CameraXSegmentRecorder.kt
git commit -m "perf(android): skip the preview overlay effect outside both-camera mode"
```

### Task 3.2: Hoist the per-frame allocations out of the PiP draw

**Files:**
- Modify: `modules/loopcam-recorder/android/src/main/java/expo/modules/loopcamrecorder/WatermarkOverlay.kt:200-245` (`drawPip`)

`drawPip` allocates a `RectF` and a `Rect` on every frame — 60 objects a second in `both` mode, on the draw thread, forever. `pipClip` is already hoisted for exactly this reason; these two were missed.

- [ ] **Step 1: Add the fields beside `pipClip`**

```kotlin
/** Reused rather than allocated per frame, like [pipClip] — this runs 30 times a second. */
private val pipDst = RectF()
private val pipSrc = Rect()
```

- [ ] **Step 2: Rewrite the body to mutate them**

```kotlin
pipDst.set(left, top, right, bottom)

val sourceAspect = bitmap.width.toFloat() / bitmap.height
val targetAspect = pipWidth / pipHeight
if (sourceAspect > targetAspect) {
  val cropWidth = bitmap.height * targetAspect
  val x = ((bitmap.width - cropWidth) / 2f).toInt()
  pipSrc.set(x, 0, x + cropWidth.toInt(), bitmap.height)
} else {
  val cropHeight = bitmap.width / targetAspect
  val y = ((bitmap.height - cropHeight) / 2f).toInt()
  pipSrc.set(0, y, bitmap.width, y + cropHeight.toInt())
}

val corner = pipHeight * WatermarkStyle.Pip.CORNER_FRACTION
pipClip.reset()
pipClip.addRoundRect(pipDst, corner, corner, Path.Direction.CW)

canvas.save()
canvas.clipPath(pipClip)
canvas.drawBitmap(bitmap, pipSrc, pipDst, pipPaint)
canvas.restore()

pipBorderPaint.strokeWidth = minOf(width, height) * WatermarkStyle.Pip.BORDER_WIDTH_FRACTION
canvas.drawRoundRect(pipDst, corner, corner, pipBorderPaint)
```

This is safe without synchronisation for the same reason the existing caches are: CameraX calls the draw listener on `thread` and nowhere else.

- [ ] **Step 3: Verify**

Record 60 s in `both` mode. The inset must be in the same place, the same size, with the same rounded corners and border as before. Diff a frame against a pre-change recording if in any doubt.

- [ ] **Step 4: Commit**

```bash
git add modules/loopcam-recorder/android/src/main/java/expo/modules/loopcamrecorder/WatermarkOverlay.kt
git commit -m "perf(android): reuse the PiP rects instead of allocating per frame"
```

### Task 3.3: Pin the encoder bitrate to the tier's own budget

**Files:**
- Modify: `modules/loopcam-recorder/android/src/main/java/expo/modules/loopcamrecorder/CameraXSegmentRecorder.kt:120-124`
- Reference: `modules/loopcam-recorder/src/config.ts:12-18` (`BITRATE_MBPS`)

`QualitySelector` picks a resolution and leaves the bitrate to CameraX's default, which is generous — and every extra megabit is encoder power plus flash write traffic, both of which are heat. The JS side already declares the intended budget in `BITRATE_MBPS`; iOS already applies it (`SegmentRecorder.swift:483`). Android does not.

- [ ] **Step 1: Mirror the ladder in Kotlin**

Add to `VideoQuality` in `RecorderTypes.kt`:

```kotlin
/**
 * Target encoder bitrate, in bits per second. Mirrors `BITRATE_MBPS` in
 * `config.ts`, which is also what the storage projection in Settings quotes —
 * so a buffer that Settings says will take 1.2 GB now actually takes about
 * that. Left to CameraX's default, the encoder ran well above this: bits the
 * road does not need, paid for twice in encoder power and flash writes.
 */
val bitrate: Int
  get() = when (this) {
    SD_360 -> 800_000
    SD_480 -> 1_200_000
    HD_720 -> 2_500_000
    HD_1080 -> 5_000_000
    UHD_4K -> 20_000_000
  }
```

- [ ] **Step 2: Apply it**

```kotlin
val recorder = Recorder.Builder()
  .setQualitySelector(QualitySelector.fromOrderedList(qualityLadder(config.videoQuality)))
  // A target, not a cap: the encoder still spends more on a hard scene and less
  // on an empty road, which is the behaviour a variable-bitrate encoder is for.
  .setTargetVideoEncodingBitRate(config.videoQuality.bitrate)
  .build()
```

- [ ] **Step 3: Verify the footage is still good enough**

Record 60 s at 1080p of a moving scene with detail — trees, a textured wall, ideally actual driving. Then read a number plate in the footage at 10 m. If it is not readable, raise `HD_1080` to 8 Mbps and re-test; **legibility wins over the battery number here, without argument.** Record whichever value you land on and why.

Check the file size matches: `ls -l` on a 10 s clip at 5 Mbps should be roughly 6 MB.

- [ ] **Step 4: Measure and commit**

Label `phase3-bitrate`. Expect a modest power delta and a large storage delta.

```bash
git add modules/loopcam-recorder/android/src/main/java/expo/modules/loopcamrecorder/RecorderTypes.kt modules/loopcam-recorder/android/src/main/java/expo/modules/loopcamrecorder/CameraXSegmentRecorder.kt
git commit -m "perf(android): target the tier's declared bitrate instead of CameraX's default"
```

---

## Phase 4 — JS runtime

### Task 4.1: Stop the readout ticker when nobody can see it

**Files:**
- Modify: `src/hooks/useRecorder.ts:196-206`

The 250 ms interval is correct for a *visible* clock — the comment at `:190-196` explains why 1 s drifts and visibly skips, and that reasoning stands. What is wrong is that it keeps running, re-rendering `RecorderScreen` four times a second, while the app is backgrounded or the screen is blacked out. On a two-hour drive that is 28,800 React renders nobody sees.

- [ ] **Step 1: Add the failing test**

```ts
// src/hooks/__tests__/useRecorder.test.ts
import { renderHook, act } from '@testing-library/react-native';
import { AppState } from 'react-native';

// Only the ticker's gating is under test here; the native module is mocked to a
// stable recording state.
jest.mock('../../../modules/loopcam-recorder', () => require('./loopcamMock'));

it('stops re-rendering while the app is backgrounded', async () => {
  jest.useFakeTimers();
  const { result } = renderHook(() => useRecorder());
  await act(async () => { await result.current.play(); });

  const before = result.current.status.elapsedSec;
  act(() => { AppState.currentState = 'background'; emitAppState('background'); });
  act(() => { jest.advanceTimersByTime(5_000); });
  expect(result.current.status.elapsedSec).toBe(before);

  // …and catches up in one step on return, rather than staying frozen.
  act(() => { emitAppState('active'); });
  expect(result.current.status.elapsedSec).toBeGreaterThan(before);
});
```

Write `src/hooks/__tests__/loopcamMock.ts` alongside it, returning a fixed `BufferStatus` from `start`/`getStatus` and no-op event subscriptions.

- [ ] **Step 2: Run to verify failure**

Run: `pnpm test src/hooks`
Expected: FAIL — the elapsed value advances while backgrounded.

- [ ] **Step 3: Implement**

```ts
/**
 * Whether the readouts are worth re-computing.
 *
 * The clock is extrapolated at 4 Hz so its seconds digit flips on time — see
 * below — but that is only worth paying for while a human is looking at it. The
 * buffer is native's, and it keeps running regardless; this only gates the
 * display. Backgrounded, or blacked out by driving mode, the ticker stops
 * entirely and one render on return catches the clock up.
 */
const [visible, setVisible] = useState(() => AppState.currentState === 'active');
useEffect(() => {
  const subscription = AppState.addEventListener('change', (next) => {
    setVisible(next === 'active');
    // Immediate, so returning to the app does not show a stale clock for up to
    // a quarter of a second.
    if (next === 'active') setNow(Date.now());
  });
  return () => subscription.remove();
}, []);

useEffect(() => {
  if (!isRecording || !visible) return;
  setNow(Date.now());
  const id = setInterval(() => setNow(Date.now()), TICK_MS);
  return () => clearInterval(id);
  // Deliberately not keyed on `status`: re-basing the ticker on every event
  // is what used to make the clock lurch forward and then fall back.
}, [isRecording, visible]);
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm test src/hooks`
Expected: PASS.

- [ ] **Step 5: Verify on device**

Background the app for 60 s while recording, return: the elapsed clock reads the correct total immediately, not 60 s behind. This works because the clock is derived from `anchorRef`, not accumulated — confirm it, do not assume it.

- [ ] **Step 6: Commit**

```bash
git add src/hooks
git commit -m "perf: pause the readout ticker while the app is not visible"
```

### Task 4.2: Also gate the ticker on driving mode

**Files:**
- Modify: `src/hooks/useRecorder.ts`, `src/screens/RecorderScreen.tsx`

- [ ] **Step 1: Accept an external visibility override**

Give `useRecorder` an option: `useRecorder({ preview, readoutsVisible = true })`, and `&& readoutsVisible` in the ticker's guard. `RecorderScreen` passes `!dimmed`.

There is a load order to respect: `useDrivingDim` needs `isRecording`, which comes from `useRecorder`. Call `useRecorder` first, then `useDrivingDim(isRecording)`, then pass `dimmed` back in — which means `readoutsVisible` has to be a ref-backed setter rather than a render-time argument, or the two hooks deadlock on each other. Use the simplest form that works:

```tsx
const recorder = useRecorder();
const { dimmed, wake } = useDrivingDim(recorder.isRecording);
recorder.setReadoutsVisible(!dimmed); // idempotent setState, no-op when unchanged
```

- [ ] **Step 2: Verify**

Dim the screen for 60 s, wake it: the clock is correct immediately.

- [ ] **Step 3: Commit**

```bash
git add src/hooks/useRecorder.ts src/screens/RecorderScreen.tsx
git commit -m "perf: stop the readout ticker while the screen is blacked out"
```

---

## Phase 5 — Thermal and battery guardrails

This is the phase that answers "the phone gets hot on a long trip" directly. The others reduce the heat; this one makes the app behave when it happens anyway — mounted on a windscreen, in sun, with no airflow, often charging. A recorder that quietly degrades keeps recording; one that ignores the OS gets its camera taken away mid-drive.

### Task 5.1: Thermal state, Android

**Files:**
- Create: `modules/loopcam-recorder/android/src/main/java/expo/modules/loopcamrecorder/ThermalMonitor.kt`
- Modify: `LoopcamRecorderModule.kt` (start/stop it with the session, emit the event)

- [ ] **Step 1: Write the monitor**

```kotlin
package expo.modules.loopcamrecorder

import android.content.Context
import android.os.Build
import android.os.PowerManager
import android.util.Log

/**
 * What the OS thinks of the device's temperature, and nothing more.
 *
 * A dashcam lives in the worst thermal position a phone ever occupies: on
 * glass, in sun, with no airflow, usually charging. Past
 * `THERMAL_STATUS_SEVERE` the platform starts throttling the CPU and GPU, and
 * past `CRITICAL` it will shut the camera down on its own — with no warning to
 * the user, in the middle of a drive, which is exactly the failure the rolling
 * buffer exists to prevent. Reacting one step earlier turns that into a
 * deliberate, announced step down.
 *
 * `addThermalStatusListener` is API 29; `minSdkVersion` is 26, so below that
 * this reports NONE forever and the recorder behaves as it always has.
 */
internal class ThermalMonitor(
  context: Context,
  private val onChange: (Int) -> Unit,
) : AutoCloseable {

  private val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
  private var listener: PowerManager.OnThermalStatusChangedListener? = null

  val status: Int
    get() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      power.currentThermalStatus
    } else {
      PowerManager.THERMAL_STATUS_NONE
    }

  fun start() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
    val callback = PowerManager.OnThermalStatusChangedListener { level ->
      Log.i(TAG, "thermal status -> $level")
      onChange(level)
    }
    listener = callback
    power.addThermalStatusListener(callback)
    onChange(status)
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
```

- [ ] **Step 2: Add the JS event**

In `LoopcamRecorder.types.ts`:

```ts
/**
 * How hot the device is, normalised across the platforms.
 *
 * `serious` maps to Android's THERMAL_STATUS_SEVERE and iOS's `.serious`:
 * the OS is already throttling. `critical` is one step from the system taking
 * the camera away by itself.
 */
export type ThermalLevel = 'nominal' | 'fair' | 'serious' | 'critical';
```

and in `LoopcamRecorderEvents`:

```ts
/**
 * Fired when the device's thermal state changes, and once on Play.
 *
 * `degradedTo` is non-null when the recorder stepped the quality down by
 * itself — the UI reports what happened rather than leaving the driver to
 * notice their 1080p footage is 720p.
 */
onThermalChange: (payload: {
  level: ThermalLevel;
  degradedTo: VideoQuality | null;
}) => void;
```

- [ ] **Step 3: Degrade on `serious`, stop on `critical`**

In the module's thermal handler:

```kotlin
// SEVERE: the platform is throttling already, and the encoder is the largest
// thing we control. Stepping down one tier at the next clip boundary costs
// resolution; doing nothing costs the whole session when the OS takes the
// camera at CRITICAL. The tier is not persisted — this is a response to a
// condition, not a preference, and the next drive starts at what the driver
// chose.
//
// CRITICAL: save the buffer and stop. Everything recorded so far survives,
// which is the one outcome that must not depend on the OS's timing.
```

Rebind at a clip boundary only (`SegmentController` already has that seam) so the buffer takes no gap.

- [ ] **Step 4: Verify**

Force the state rather than waiting for a hot phone: `adb shell cmd thermalservice override-status 3` (SEVERE) and `4` (CRITICAL). Expected: at 3 an `onThermalChange` with `level: 'serious'` and a step down to the next tier, no gap in the buffer; at 4 an automatic Save followed by a Stop, with the saved clip covering the whole window. Reset with `adb shell cmd thermalservice reset`.

- [ ] **Step 5: Commit**

```bash
git add modules/loopcam-recorder/android modules/loopcam-recorder/src
git commit -m "feat(android): step the recorder down on thermal pressure instead of waiting to be killed"
```

### Task 5.2: Thermal state, iOS

**Files:**
- Create: `modules/loopcam-recorder/ios/ThermalMonitor.swift`
- Modify: `LoopcamRecorderModule.swift`

- [ ] **Step 1: Write the monitor**

```swift
import Foundation

/// The iOS half of thermal awareness. `ProcessInfo.thermalState` is the same
/// signal Android's `PowerManager` gives, one enum shorter, and the mapping to
/// `ThermalLevel` is exact: `.nominal`, `.fair`, `.serious`, `.critical`.
///
/// iOS is stricter than Android here — at `.critical` the system will terminate
/// a capture session on its own, so the same rule applies and for the same
/// reason: save the buffer while saving it is still our decision.
final class ThermalMonitor {
  private let onChange: (ProcessInfo.ThermalState) -> Void
  private var observer: NSObjectProtocol?

  init(onChange: @escaping (ProcessInfo.ThermalState) -> Void) {
    self.onChange = onChange
  }

  func start() {
    observer = NotificationCenter.default.addObserver(
      forName: ProcessInfo.thermalStateDidChangeNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      self?.onChange(ProcessInfo.processInfo.thermalState)
    }
    onChange(ProcessInfo.processInfo.thermalState)
  }

  func stop() {
    observer.map(NotificationCenter.default.removeObserver)
    observer = nil
  }
}
```

- [ ] **Step 2: Wire the same degrade/stop policy as Android**

Same rules, same event payload. The two platforms must agree — a driver comparing an iPhone and an Android in the same car should see the same behaviour.

- [ ] **Step 3: Verify**

There is no simulator override for thermal state. Either: (a) inject the state in a debug build via a hidden `__setThermalStateForTesting` function and exercise both branches, or (b) reproduce it physically — 4K, both cameras, screen at full brightness, charging, phone in direct sun. Do (a) for the logic and (b) once, for real, to confirm the thresholds fire before the OS acts.

- [ ] **Step 4: Commit**

```bash
git add modules/loopcam-recorder/ios
git commit -m "feat(ios): step the recorder down on thermal pressure"
```

### Task 5.3: Implement `autoStopBatteryPercent`

**Files:**
- Create: `modules/loopcam-recorder/android/.../BatteryMonitor.kt`, `modules/loopcam-recorder/ios/BatteryMonitor.swift`
- Modify: both `LoopcamRecorderModule`s

`autoStopBatteryPercent` defaults to 15, is persisted by both `ConfigStore`s, is surfaced in `RecorderConfig`, and is read by **nothing**. §6 of the development plan promises "auto-save the buffer and stop below this battery level". The `SavedClip.trigger` type already has a `lowBattery` case waiting for it.

- [ ] **Step 1: Write the monitors**

Android: register for `Intent.ACTION_BATTERY_CHANGED` in the `RecordingService` (a sticky broadcast; poll it on each clip boundary rather than holding a receiver — the boundary is already a wakeup and this needs no finer resolution than that).
iOS: `UIDevice.current.isBatteryMonitoringEnabled = true` and read `batteryLevel` at the same seam.

Check on the clip boundary, not on a timer: it is a wakeup that already happens, and a battery level does not move meaningfully inside 10 seconds.

- [ ] **Step 2: Act on it**

```
// Below the threshold: save the buffer, then stop. In that order and never the
// other way round — the whole point of the setting is that the footage in hand
// survives the phone dying, so a stop that discarded the buffer first would
// invert it. `trigger: .lowBattery` so the gallery can say why.
//
// Zero disables, per the field's documented contract. Ignore the check entirely
// while charging: a phone on a car charger at 12% is climbing, not dying, and
// stopping the recorder there is simply wrong.
```

- [ ] **Step 3: Verify**

Android: `adb shell dumpsys battery set level 14` with the threshold at 15, then `adb shell dumpsys battery set ac 0` to fake unplugged. Expected: one save with `trigger: 'lowBattery'`, then a stop, then no further recording. Reset with `adb shell dumpsys battery reset`.
Also verify `set ac 1` (charging) at level 5 does **not** stop the recorder.
iOS: set the threshold to just under the device's real level and let it cross, or inject via a debug hook.

- [ ] **Step 4: Commit**

```bash
git add modules/loopcam-recorder
git commit -m "feat: implement the auto-stop battery threshold that was already in the config"
```

---

## Phase 6 — Defaults and the user-facing power settings

### Task 6.1: A power group in Settings

**Files:**
- Modify: `src/screens/SettingsScreen.tsx`
- Modify: `modules/loopcam-recorder/src/LoopcamRecorder.types.ts`, `config.ts`, both `ConfigStore`s, both `RecorderTypes`

- [ ] **Step 1: Add the config fields**

```ts
/**
 * Black the screen out after this many seconds without a tap while recording.
 * 0 keeps the viewfinder up for the whole drive — which is the single most
 * expensive thing this app can do, so the default is not that.
 */
screenDimAfterSec: number;

/**
 * Step the quality down by itself when the device gets hot, rather than
 * recording at the chosen tier until the OS takes the camera away.
 */
thermalAutoDegrade: boolean;
```

Defaults: `screenDimAfterSec: 20`, `thermalAutoDegrade: true`. Follow the existing per-field storage convention in both `ConfigStore`s — a config written by a newer build and read by an older one must still load.

- [ ] **Step 2: Add the rows**

A "Power" group under the existing ones, with `SettingRow`/`SettingSwitch`. Screen dim as a small set of choices (`Never / 10 s / 20 s / 1 min`), thermal auto-degrade as a switch.

- [ ] **Step 3: Add the honest note**

Under the quality picker, a line stating what the tier costs per hour, not just on disk. Use the measured Phase 0 numbers, not estimates — this is the whole reason the protocol exists. Something in the shape of: `1080p — about 12% battery per hour on this class of device. 4K roughly doubles it.` Only write a number that came out of a real run.

- [ ] **Step 4: Verify**

Change each setting, force-quit, relaunch, confirm it persisted. Change `screenDimAfterSec` mid-recording and confirm it takes effect without disturbing the buffer.

- [ ] **Step 5: Commit**

```bash
git add src modules/loopcam-recorder
git commit -m "feat: add a power settings group with screen dim and thermal degradation"
```

### Task 6.2: Final measurement and write-up

- [ ] **Step 1: Full run on both platforms**

Same protocol, label `final`, on the merged branch. Also run one with driving mode disabled, to record what the pipeline changes alone bought.

- [ ] **Step 2: Write up `docs/benchmarks/results.md`**

A table: phase, platform, battery %/hour, peak battery temperature, versus baseline. Plus a short section on what did *not* help and why — including the microphone, so this question does not get re-litigated in six months.

- [ ] **Step 3: Commit**

```bash
git add docs/benchmarks/results.md
git commit -m "docs: record battery and thermal optimization results"
```

---

## Out of scope

- **Removing the microphone.** Under 1% of the load, and load-bearing for iOS background execution. The `audioEnabled` toggle already exists for users who want it off.
- **Implementing impact detection.** `impactDetectionEnabled` is dead config like the battery threshold was, but it is a feature, not an optimization — and an always-on accelerometer is a (small) power cost, not a saving. Separate plan.
- **Reducing the GNSS rate.** 1 Hz high-accuracy is what makes the Doppler speed trustworthy, and the burned-in speed is evidence. 30–80 mW is the right price for it. The one legitimate saving — not starting the client at all when tagging is off — is already implemented.
- **Re-encoding or transcoding changes.** Save is a stream-copy concat and the watermark is burned in at capture precisely so it stays that way. Nothing in this plan may change that.
