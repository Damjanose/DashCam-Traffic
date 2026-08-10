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

/**
 * Default delay before the screen goes dark, when the config has not said.
 * Settings offers 10 s, 20 s, 1 min and never.
 */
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

/**
 * @param dimAfterMs how long without a tap before dimming. Zero or less means
 *   never — the driver has chosen a permanently lit viewfinder, which is theirs
 *   to choose even though it is the most expensive setting in the app.
 */
export function nextDimState(
  state: DimState,
  event: DimEvent,
  nowMs: number,
  dimAfterMs: number = DIM_AFTER_MS,
): DimState {
  switch (event.type) {
    case 'interaction':
    case 'foreground':
    case 'recordingStopped':
      // Identity when nothing would change, so the screen can dispatch on every
      // touch without re-rendering the whole HUD on a scroll.
      return state.dimmed || state.lastInteractionMs !== nowMs
        ? { dimmed: false, lastInteractionMs: nowMs }
        : state;
    case 'tick': {
      const dimmed = dimAfterMs > 0 && nowMs - state.lastInteractionMs >= dimAfterMs;
      return dimmed === state.dimmed ? state : { ...state, dimmed };
    }
  }
}
