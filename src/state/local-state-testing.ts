import { LocalStateStore } from './local-state.js';
import {
  setReleasedDirectoryCleanupForTesting,
  type ReleasedDirectoryCleanup,
} from './local-state-lock-effects.js';

export function createLocalStateStoreForTesting(
  statePath: string,
  cleanup: ReleasedDirectoryCleanup,
): LocalStateStore {
  const store = new LocalStateStore(statePath);
  setReleasedDirectoryCleanupForTesting(store, cleanup);
  return store;
}
