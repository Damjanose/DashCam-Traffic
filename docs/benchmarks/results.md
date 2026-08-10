# Battery & thermal results

Measurements taken under `battery-protocol.md`. One row per run.

> **Status: nothing here has been measured.**
>
> Every change on `perf/battery-and-thermal` was reasoned from reading the code
> and verified only by compilers and unit tests. The table below is deliberately
> empty rather than filled with estimates — the whole point of the protocol is
> that a claim without a number is not a finding. Fill it in before this branch
> is merged, or merge it knowing that is what you are doing.

## Runs

| Date | Commit | Device | Label | Battery %/h | Peak temp | Notes |
|---|---|---|---|---|---|---|
| | | | `baseline` (main) | | | |
| | | | `phase1-dim` | | | |
| | | | `phase1-idletimer` | | | |
| | | | `phase2-nv12` | | | |
| | | | `phase2-30fps` | | | |
| | | | `phase3-preview-effect` | | | |
| | | | `phase3-bitrate` | | | |
| | | | `final` (defaults) | | | |
| | | | `final-nodim` (dim off) | | | |

`final-nodim` exists so the pipeline work can be separated from driving mode.
Driving mode is expected to dominate; without that row it will be impossible to
tell whether Phases 2 and 3 bought anything at all.

## What each change was expected to do

Estimates only — this is the hypothesis each commit is testing, not a result.

| Change | Expected | Where |
|---|---|---|
| Driving-mode blackout | 1.5–3.0 W while dimmed | `src/hooks/useDrivingDim.ts` |
| Conditional iOS idle timer | lets the screen sleep entirely | `LoopcamRecorderModule.swift` |
| NV12 composite | removes 2 full-frame conversions/frame | `SegmentRecorder.swift` |
| Core Image colour management off | removes 2 more | `WatermarkRenderer.swift` |
| 30 fps clamp (iOS) | halves the work on 60 fps devices | `SegmentRecorder.swift` |
| Android preview overlay skip | one GPU pass/frame outside `both` | `CameraXSegmentRecorder.kt` |
| Android bitrate target | less encoder work, much less disk | `CameraXSegmentRecorder.kt` |
| JS ticker gating | ~28,000 renders over two hours | `src/hooks/useRecorder.ts` |

## What did not help, and why

Recorded so these do not get re-litigated later.

### Removing the microphone

The original question that started this work. Audio capture plus AAC encoding is
on the order of **10–30 mW** — under 1% of the load, against 1.5–3 W for the
display and ~1 W for camera and encode. Removing it would not be measurable.

It is also load-bearing on iOS. `UIBackgroundModes` declares `audio` and
`location`, and each is only live when its feature is on: `audio` needs the
`AVAudioSession` that adding the mic input activates
(`SegmentRecorder.swift`), `location` needs `allowsBackgroundLocationUpdates`
(`LocationTracker.swift`). With both off, iOS suspends the app when the screen
locks and the buffer stops silently, mid-drive. That is why `applyIdleTimer`
pins the screen awake in exactly that configuration and no other.

The `audioEnabled` toggle already exists for users who want it off. If it ever
becomes the default, iOS needs a replacement keep-alive first.

### Lowering the GNSS rate

1 Hz `PRIORITY_HIGH_ACCURACY` costs 30–80 mW, and it is what makes the Doppler
speed trustworthy. The burned-in speed is evidence; a cheaper fix rate would
make it a worse number. The one legitimate saving — not starting the client at
all when tagging is off — was already implemented before this work.

### Re-encoding anything

Save is a stream-copy concat and the watermark is burned in at capture
specifically so it stays that way. Nothing in this work changes that, and
nothing should: drawing text at merge time would mean decoding, compositing and
re-encoding the whole window on every Save.

## Dead config found along the way

Three settings were persisted by both platforms and read by nothing:

- `autoStopBatteryPercent` — **now implemented** (Phase 5).
- `VideoQuality.bitrateBps` / `BITRATE_MBPS` — **now applied on Android**
  (Phase 3). Was already applied on iOS.
- `impactDetectionEnabled` — still dead. There is no accelerometer code
  anywhere in the module. Out of scope here: it is a feature, and an always-on
  sensor is a small power *cost*, not a saving.
