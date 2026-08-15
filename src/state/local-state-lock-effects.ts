import { rm } from 'node:fs/promises';

export type ReleasedDirectoryCleanup = (path: string) => Promise<void>;

const testCleanups = new WeakMap<object, ReleasedDirectoryCleanup>();

export async function removeReleasedDirectory(owner: object, path: string): Promise<void> {
  const testCleanup = testCleanups.get(owner);
  if (testCleanup === undefined) {
    await rm(path, { recursive: true, force: true });
  } else {
    await testCleanup(path);
  }
}

export function setReleasedDirectoryCleanupForTesting(
  owner: object,
  cleanup: ReleasedDirectoryCleanup,
): void {
  testCleanups.set(owner, cleanup);
}
