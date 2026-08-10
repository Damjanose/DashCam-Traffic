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
    const state = nextDimState(
      initialDimState(0),
      { type: 'recordingStopped' },
      DIM_AFTER_MS * 3,
    );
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

  it('never dims when the delay is zero', () => {
    // "Never dim" in Settings. The most expensive choice in the app, and the
    // driver's to make.
    expect(nextDimState(at(0), { type: 'tick' }, 10 * 60 * 1000, 0).dimmed).toBe(false);
  });

  it('honours a delay other than the default', () => {
    expect(nextDimState(at(0), { type: 'tick' }, 9_999, 10_000).dimmed).toBe(false);
    expect(nextDimState(at(0), { type: 'tick' }, 10_000, 10_000).dimmed).toBe(true);
    // And a longer one does not dim at the default's boundary.
    expect(nextDimState(at(0), { type: 'tick' }, DIM_AFTER_MS, 60_000).dimmed).toBe(false);
  });

  it('returns the same object when a wake event changes nothing', () => {
    // The screen dispatches `interaction` on every touch. Allocating a new
    // state for each one would re-render the whole driving screen on a scroll.
    const lit = at(1_000);
    expect(nextDimState(lit, { type: 'interaction' }, 1_000)).toBe(lit);
  });
});
