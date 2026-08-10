import { act, renderHook } from '@testing-library/react-native';
import { AppState } from 'react-native';

import { LoopcamRecorder } from '../../../modules/loopcam-recorder';
import { useRecorder } from '../useRecorder';

// The barrel cannot be `requireActual`'d: importing it runs
// `requireNativeModule('LoopcamRecorder')`, which throws under Jest before any
// of it is reachable. So the barrel is rebuilt here from its two *pure*
// submodules plus a stub engine. Those submodules are the real ones on purpose
// — `maxClipsFor` and `resolveQuality` are the arithmetic the readouts are made
// of, and a test that stubbed them too would be testing nothing.
//
// The factory is hoisted above the imports, so it requires everything inside
// itself rather than closing over module scope.
jest.mock('../../../modules/loopcam-recorder', () => ({
  ...jest.requireActual('../../../modules/loopcam-recorder/src/config'),
  ...jest.requireActual('../../../modules/loopcam-recorder/src/capabilities'),
  ...jest.requireActual('../../testing/loopcamRecorderStub').createRecorderStub(),
}));

/** Drives the AppState listener the hook subscribes to. */
const emitAppState = (next: 'active' | 'background') => {
  (AppState.addEventListener as jest.Mock).mock.calls
    .filter(([event]) => event === 'change')
    .forEach(([, handler]) => handler(next));
};

/** Renders the hook and gets it into the recording state. */
const renderRecording = async () => {
  // Awaited: `renderHook` is async as of Testing Library 14 — it returns a
  // promise, and destructuring `result` off it straight away silently yields
  // undefined rather than failing anywhere near the cause.
  const rendered = await renderHook(() => useRecorder({ preview: false }));
  await act(async () => {
    await rendered.result.current.play();
  });
  return rendered;
};

describe('useRecorder readout ticker', () => {
  beforeEach(() => {
    // The mock factory runs once for the module, so the stub's status survives
    // between tests unless it is put back.
    (LoopcamRecorder as unknown as { __resetForTests: () => void }).__resetForTests();
    jest.useFakeTimers();
    jest.spyOn(AppState, 'addEventListener').mockReturnValue({
      remove: () => undefined,
    } as never);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('advances the clock while recording and visible', async () => {
    const { result } = await renderRecording();
    const before = result.current.status.elapsedSec;

    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });

    expect(result.current.status.elapsedSec).toBeGreaterThan(before);
  });

  it('stops re-computing the readouts while the app is backgrounded', async () => {
    const { result } = await renderRecording();
    await act(async () => {
      jest.advanceTimersByTime(1_000);
    });
    const before = result.current.status.elapsedSec;

    await act(async () => emitAppState('background'));
    await act(async () => {
      jest.advanceTimersByTime(10_000);
    });

    expect(result.current.status.elapsedSec).toBe(before);
  });

  it('catches the clock up in one step on return, rather than staying frozen', async () => {
    const { result } = await renderRecording();
    const before = result.current.status.elapsedSec;

    await act(async () => emitAppState('background'));
    await act(async () => {
      jest.advanceTimersByTime(10_000);
    });
    await act(async () => emitAppState('active'));

    // The clock is anchored to the instant Play was pressed rather than
    // accumulated tick by tick, so a paused ticker loses nothing. That is what
    // makes it safe to stop it at all.
    expect(result.current.status.elapsedSec).toBeGreaterThanOrEqual(before + 10);
  });

  it('does not tick while stopped', async () => {
    const { result } = await renderHook(() => useRecorder({ preview: false }));
    const before = result.current.status.elapsedSec;

    await act(async () => {
      jest.advanceTimersByTime(10_000);
    });

    expect(result.current.status.elapsedSec).toBe(before);
  });
});
