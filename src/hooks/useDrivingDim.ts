import * as Brightness from 'expo-brightness';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';

import {
  DIM_BRIGHTNESS,
  initialDimState,
  nextDimState,
  type DimEvent,
  type DimState,
} from '../lib/screenDim';

/**
 * How often idleness is re-checked. Coarse on purpose: this ticker exists only
 * to notice a 20-second timeout, and one running at the readouts' rate would
 * put back most of the JS wakeups this whole mode is trying to remove.
 */
const IDLE_POLL_MS = 2_000;

/**
 * Driving mode: the screen goes black after a spell without a tap, and comes
 * back on the next one. Recording is never touched — the buffer belongs to the
 * native controller and does not know this exists.
 *
 * `setBrightnessAsync` is app-scoped on both platforms, but restoring differs.
 * Android sets an override on the activity's window, and
 * `restoreSystemBrightnessAsync` clears it — which hands the screen back to
 * auto-brightness, where writing a captured value back would have frozen it at
 * whatever the sun was doing when Play was pressed. iOS has no such call: there
 * `UIScreen.main.brightness` is global and outlives the app, so the value is
 * captured before the first dim and written back by hand. That difference is
 * also why iOS restores on background as well as on wake — a crash while
 * dimmed would otherwise hand the user a phone at zero brightness with no
 * obvious way back.
 */
export function useDrivingDim(isRecording: boolean, dimAfterSec: number) {
  // Read through a ref so a settings change mid-drive reaches the reducer
  // without re-creating it — which would reset the idle window and light the
  // screen back up every time any unrelated setting was touched.
  const dimAfterMs = useRef(dimAfterSec * 1000);
  dimAfterMs.current = dimAfterSec * 1000;

  const [state, dispatch] = useReducer(
    (current: DimState, event: DimEvent) =>
      nextDimState(current, event, Date.now(), dimAfterMs.current),
    Date.now(),
    initialDimState,
  );

  const [appActive, setAppActive] = useState(() => AppState.currentState === 'active');
  const originalBrightness = useRef<number | null>(null);

  const wake = useCallback(() => dispatch({ type: 'interaction' }), []);

  // The idle ticker only runs while recording, so a parked phone on the standby
  // screen never dims and never polls.
  useEffect(() => {
    if (!isRecording || dimAfterSec <= 0) {
      dispatch({ type: 'recordingStopped' });
      return;
    }
    dispatch({ type: 'interaction' });
    const id = setInterval(() => dispatch({ type: 'tick' }), IDLE_POLL_MS);
    return () => clearInterval(id);
  }, [isRecording, dimAfterSec]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      const active = next === 'active';
      setAppActive(active);
      if (active) dispatch({ type: 'foreground' });
    });
    return () => subscription.remove();
  }, []);

  // The one side effect: the panel follows `dimmed`, but only while this app is
  // the one on screen. Backgrounded, the brightness goes back first — whatever
  // is in front of the user now did not ask to be dark.
  const dim = state.dimmed && appActive;
  useEffect(() => {
    let cancelled = false;

    const restore = async () => {
      if (Platform.OS === 'android') {
        await Brightness.restoreSystemBrightnessAsync();
        return;
      }
      const original = originalBrightness.current;
      if (original === null) return;
      originalBrightness.current = null;
      await Brightness.setBrightnessAsync(original);
    };

    const apply = async () => {
      if (!dim) {
        await restore();
        return;
      }
      if (Platform.OS !== 'android' && originalBrightness.current === null) {
        originalBrightness.current = await Brightness.getBrightnessAsync();
      }
      // Checked after the await: a tap during that round trip means the screen
      // is wanted back, and dimming anyway would black it out under the user's
      // finger with nothing left to schedule the restore.
      if (!cancelled) await Brightness.setBrightnessAsync(DIM_BRIGHTNESS);
    };

    void apply();
    return () => {
      cancelled = true;
    };
  }, [dim]);

  // Unmount — navigating to Settings, a reload — must not leave the panel dark
  // on a screen that has no wake tap on it. Separate from the effect above so
  // it runs on unmount only, rather than on every change of `dim`.
  useEffect(
    () => () => {
      if (Platform.OS === 'android') {
        void Brightness.restoreSystemBrightnessAsync();
        return;
      }
      const original = originalBrightness.current;
      originalBrightness.current = null;
      if (original !== null) void Brightness.setBrightnessAsync(original);
    },
    [],
  );

  return { dimmed: dim, wake };
}
