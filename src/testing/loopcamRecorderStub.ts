import { DEFAULT_CONFIG } from '../../modules/loopcam-recorder/src/config';
import type { BufferStatus } from '../../modules/loopcam-recorder/src/LoopcamRecorder.types';

/**
 * A stand-in for the native engine, for tests about what the *hook* does.
 *
 * Imports reach past the barrel deliberately: `modules/loopcam-recorder`
 * resolves `requireNativeModule('LoopcamRecorder')` at load, which throws under
 * Jest, so anything a test touches has to come from the pure submodules
 * directly.
 *
 * Deliberately inert: it holds one status, hands it back, and never emits.
 * The behaviour under test is *when the readout ticker runs*, which is a
 * question about visibility and nothing else — a stub that also simulated clip
 * boundaries would make a passing test depend on timing the native side owns.
 *
 * Not under `__mocks__`: Jest resolves that directory as automatic manual
 * mocks, and `requireActual` on a path inside it comes back empty. Not under
 * `__tests__` either, where the default `testMatch` would run it as a suite and
 * fail on finding no tests in it.
 */
export const idleStatus: BufferStatus = {
  state: 'idle',
  clipCount: 0,
  maxClips: 12,
  bufferedSec: 0,
  bufferedBytes: 0,
  elapsedSec: 0,
};

export const recordingStatus: BufferStatus = {
  ...idleStatus,
  state: 'recording',
  clipCount: 3,
  bufferedSec: 30,
  elapsedSec: 30,
};

/** What `useRecorder` reads and calls. Spread over the mocked barrel. */
export const createRecorderStub = () => {
  let status: BufferStatus = idleStatus;
  return {
    LoopcamRecorder: {
      /**
       * Put the stub back in the idle state, for `beforeEach`.
       *
       * The factory runs once per module, so without this a test that pressed
       * Play leaves the next one rendering against a recording engine — which
       * is how "does not tick while stopped" came to fail against a ticking
       * clock. Named with the `__` prefix because it exists for the harness and
       * has no counterpart on the real native module.
       */
      __resetForTests: () => {
        status = idleStatus;
      },
      getConfig: () => DEFAULT_CONFIG,
      getCapabilities: () => ({
        modes: ['back'],
        qualities: { back: ['1080p'], front: ['1080p'], both: ['720p'] },
      }),
      getStatus: () => status,
      hasPermissions: () => true,
      requestPermissions: async () => true,
      configure: async () => undefined,
      startPreview: async () => undefined,
      stopPreview: async () => undefined,
      start: async () => {
        status = recordingStatus;
        return status;
      },
      stop: async () => {
        status = idleStatus;
        return status;
      },
      save: async () => {
        throw new Error('not used by these tests');
      },
      addListener: () => ({ remove: () => undefined }),
    },
  };
};
