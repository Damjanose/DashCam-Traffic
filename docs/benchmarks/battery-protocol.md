# Battery & thermal measurement protocol

A result is only comparable to another result taken the same way. This document
exists so that "the app got better" is a number rather than an opinion.

Every optimization on the `perf/battery-and-thermal` branch was reasoned from
reading the code. None of it has been measured. That is what this is for.

## Fix all of this

- **Same physical device, same OS build**, for every run in a comparison.
- **Airplane mode ON, Wi-Fi OFF, Bluetooth OFF.** Location still works — GNSS is
  a receiver and needs no network — and this removes cellular, which otherwise
  swamps the signal being measured.
- **Screen brightness fixed at 60%, auto-brightness OFF.** Auto-brightness makes
  the display draw depend on the room, which is the largest term in the result.
- **Battery between 80% and 40%** for the whole run. Charge curves are
  non-linear at both ends; a run that crosses 30% is not comparable to one that
  does not.
- **NOT charging.** Charging while recording adds 5–10 W of its own heat and
  makes the battery figure meaningless.
- **Device at room temperature, idle for 10 minutes** before each run.
- **Config:** 1080p, back camera, 2 min buffer, audio ON, location tagging ON —
  unless the phase under test says otherwise.
- **Duration: 20 minutes** of recording, phone stationary, camera pointed at a
  static scene.

A static scene understates encoder load compared to real driving, because a
variable-bitrate encoder spends far less on an unchanging picture. It is used
anyway because it is repeatable, which matters more for a before/after. Do not
compare a static-scene number to a real-drive number.

### Driving mode

Driving mode blacks the screen out after 20 s, which is the single largest
saving on the branch and will hide every other effect if it is left on. So:

- Runs testing the **capture pipeline** (Phases 2, 3): set **Never dim** in
  Settings → Power, so the display cost is constant across before and after.
- Runs testing **driving mode itself** (Phase 1): leave it at 20 s and compare
  against a "Never dim" run on the same build.
- The **final** number: default settings, dim at 20 s. That is what a user gets.

## Recorded per run

| Field | Android | iOS |
|---|---|---|
| Battery % delta | `scripts/bench-android.sh` | Settings → Battery → last hour |
| Battery mAh delta | `dumpsys batterystats` | — |
| Peak battery temp | `scripts/bench-android.sh` | IR thermometer on the back |
| Thermal status | `dumpsys thermalservice` | `ProcessInfo.thermalState`, logged |
| App CPU % | `adb shell top -n 1 -o %CPU` | Xcode Debug Navigator |
| GPU / energy | Perfetto trace (optional) | Instruments → Energy Log |

Record every run as one row in `results.md`: date, commit SHA, device, phase,
battery % delta, peak temp, notes.

## The Android run

```sh
# With the app recording and the phone stationary:
scripts/bench-android.sh baseline 20
```

Battery temperature is the best proxy for skin temperature that does not need a
second instrument. It reads low compared to the glass the user touches, so use
it for *differences between runs*, not as an absolute.

## The iOS run

Xcode → Product → Profile → Energy Log, or the Debug Navigator's Energy Impact
gauge with the app attached. Attach **before** pressing Play and leave it for the
full 20 minutes. Screenshot the gauge.

The two bands that matter for Phase 2 are GPU and Overhead: the NV12 change
removes two full-frame colour conversions per frame, and turning off Core
Image's colour management removes two more. If neither band moves, the change
did not do what it was supposed to and the commit should be questioned rather
than kept on faith.

## Verifying the footage, not just the power

A power number is worthless if the footage got worse. Every run that changes the
capture path must also produce a clip that is checked by eye:

- No green or magenta cast, no washed-out or crushed blacks, no chroma smearing
  at the timestamp plate's edges. (A wrong pixel format does not error — it
  produces plausible footage with wrong colour.)
- `ffprobe -v error -select_streams v:0 -show_entries stream=r_frame_rate -of csv=p=0 clip.mp4`
  → `30/1`.
- A number plate readable at 10 m in 1080p. **Legibility wins over the battery
  number, without argument.** If the bitrate ladder costs legibility, raise it
  and record the new value.
