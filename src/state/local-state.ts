import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  endpointCandidateSchema,
  endpointIdSchema,
  validateEndpointId,
  validateEndpointCandidate,
} from '../domain/endpoints.js';
import { validateNonBlankString, validatePositiveSafeInteger } from '../domain/primitives.js';

export const registeredEndpointSchema = z
  .object({
    endpointId: endpointIdSchema,
    socketPath: z.string().trim().min(1),
    addedAt: z.iso.datetime(),
    label: z.string().trim().min(1).optional(),
  })
  .refine(
    (endpoint) => endpointCandidateSchema.safeParse({ ...endpoint, source: 'registered' }).success,
    'Registered endpoint is invalid',
  );

export const MAX_REGISTERED_ENDPOINTS = 62;

export class EndpointRegistryFullError extends Error {
  public constructor() {
    super(`Endpoint registry is limited to ${MAX_REGISTERED_ENDPOINTS} entries`);
    this.name = 'EndpointRegistryFullError';
  }
}

export const localStateV1Schema = z.object({
  schemaVersion: z.literal(1),
  endpoints: z.array(registeredEndpointSchema).max(MAX_REGISTERED_ENDPOINTS),
});

export type RegisteredEndpoint = z.infer<typeof registeredEndpointSchema>;
export type LocalStateV1 = z.infer<typeof localStateV1Schema>;

export interface LocalStateStoreOptions {
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly processIsAlive?: (pid: number) => boolean;
  readonly lockTimeoutMs?: number;
  readonly staleLockMs?: number;
  readonly retryDelayMs?: number;
}

interface LockOwner {
  readonly token: string;
  readonly pid: number;
  readonly createdAt: number;
}

const lockOwnerSchema = z.object({
  token: z.uuid(),
  pid: z.number().int().positive(),
  createdAt: z.number().nonnegative(),
});

export class LocalStateStore {
  readonly #statePath: string;
  readonly #lockPath: string;
  readonly #now: () => number;
  readonly #sleep: (milliseconds: number) => Promise<void>;
  readonly #processIsAlive: (pid: number) => boolean;
  readonly #lockTimeoutMs: number;
  readonly #staleLockMs: number;
  readonly #retryDelayMs: number;

  public constructor(statePath: string, options: LocalStateStoreOptions = {}) {
    this.#statePath = validateNonBlankString(statePath, 'State path');
    this.#lockPath = `${this.#statePath}.lock`;
    this.#now = options.now ?? Date.now;
    this.#sleep =
      options.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.#processIsAlive = options.processIsAlive ?? isProcessAlive;
    this.#lockTimeoutMs = validatePositiveSafeInteger(
      options.lockTimeoutMs ?? 2_000,
      'lockTimeoutMs',
    );
    this.#staleLockMs = validatePositiveSafeInteger(options.staleLockMs ?? 30_000, 'staleLockMs');
    this.#retryDelayMs = validatePositiveSafeInteger(options.retryDelayMs ?? 10, 'retryDelayMs');
  }

  public async read(): Promise<LocalStateV1> {
    return this.#withLock(() => this.#readUnlocked());
  }

  public async listEndpoints(): Promise<RegisteredEndpoint[]> {
    return (await this.read()).endpoints;
  }

  public async addEndpoint(endpoint: RegisteredEndpoint): Promise<RegisteredEndpoint> {
    const validatedEndpoint = await validateRegisteredEndpoint(endpoint);
    return this.#withLock(async () => {
      const state = await this.#readUnlocked();
      const existing = state.endpoints.find(
        (candidate) => candidate.endpointId === validatedEndpoint.endpointId,
      );
      if (existing !== undefined) {
        const updated = {
          ...existing,
          ...(validatedEndpoint.label === undefined ? {} : { label: validatedEndpoint.label }),
        };
        await this.#writeUnlocked({
          ...state,
          endpoints: state.endpoints.map((candidate) =>
            candidate.endpointId === updated.endpointId ? updated : candidate,
          ),
        });
        return updated;
      }
      if (state.endpoints.length >= MAX_REGISTERED_ENDPOINTS) {
        throw new EndpointRegistryFullError();
      }
      const updatedState = {
        ...state,
        endpoints: [...state.endpoints, validatedEndpoint],
      };
      await this.#writeUnlocked(updatedState);
      return validatedEndpoint;
    });
  }

  public async removeEndpoint(endpointId: string): Promise<boolean> {
    const validatedEndpointId = validateEndpointId(endpointId);
    return this.#withLock(async () => {
      const state = await this.#readUnlocked();
      const endpoints = state.endpoints.filter(
        (endpoint) => endpoint.endpointId !== validatedEndpointId,
      );
      if (endpoints.length === state.endpoints.length) {
        return false;
      }
      await this.#writeUnlocked({ ...state, endpoints });
      return true;
    });
  }

  async #withLock<T>(operation: () => Promise<T>): Promise<T> {
    const owner = await this.#acquireLock();
    try {
      return await operation();
    } finally {
      await this.#releaseLock(owner);
    }
  }

  async #readUnlocked(): Promise<LocalStateV1> {
    let contents: string;
    try {
      contents = await readFile(this.#statePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { schemaVersion: 1, endpoints: [] };
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(contents);
    } catch {
      throw new Error('Local intercom state is not valid JSON');
    }
    const version = z.object({ schemaVersion: z.number() }).safeParse(parsed);
    if (!version.success || version.data.schemaVersion !== 1) {
      throw new Error('Unsupported local intercom state schema version');
    }
    const state = localStateV1Schema.parse(parsed);
    await Promise.all(state.endpoints.map((endpoint) => validateRegisteredEndpoint(endpoint)));
    return state;
  }

  async #writeUnlocked(state: LocalStateV1): Promise<void> {
    const validatedState = localStateV1Schema.parse(state);
    const directory = dirname(this.#statePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const temporaryPath = `${this.#statePath}.tmp-${randomUUID()}`;
    const handle = await open(temporaryPath, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(validatedState, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temporaryPath, this.#statePath);
      await chmod(this.#statePath, 0o600);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }

  async #acquireLock(): Promise<LockOwner> {
    const directory = dirname(this.#statePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const startedAt = this.#now();

    while (this.#now() - startedAt < this.#lockTimeoutMs) {
      const owner: LockOwner = {
        token: randomUUID(),
        pid: process.pid,
        createdAt: this.#now(),
      };
      if (await this.#tryCreateLock(owner)) {
        return owner;
      }
      await this.#tryReclaimStaleLock();
      await this.#sleep(this.#retryDelayMs);
    }
    throw new Error('Local intercom state is busy');
  }

  async #tryCreateLock(owner: LockOwner): Promise<boolean> {
    return this.#tryCreateOwnedDirectory(this.#lockPath, owner);
  }

  async #tryCreateOwnedDirectory(path: string, owner: LockOwner): Promise<boolean> {
    const pendingPath = `${path}.pending-${owner.token}`;
    await mkdir(pendingPath, { mode: 0o700 });
    try {
      await writeFile(`${pendingPath}/owner.json`, `${JSON.stringify(owner)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      try {
        await rename(pendingPath, path);
        return true;
      } catch (error) {
        if (isAlreadyExistsError(error)) {
          return false;
        }
        throw error;
      }
    } finally {
      await rm(pendingPath, { recursive: true, force: true });
    }
  }

  async #tryReclaimStaleLock(): Promise<void> {
    const reclaimPath = `${this.#lockPath}.reclaim`;
    const reclaimOwner: LockOwner = {
      token: randomUUID(),
      pid: process.pid,
      createdAt: this.#now(),
    };
    if (!(await this.#tryCreateOwnedDirectory(reclaimPath, reclaimOwner))) {
      await this.#tryRecoverStaleReclaimGuard(reclaimPath);
      return;
    }

    try {
      let owner: LockOwner;
      try {
        owner = lockOwnerSchema.parse(
          JSON.parse(await readFile(`${this.#lockPath}/owner.json`, 'utf8')),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return;
        }
        return;
      }
      if (this.#now() - owner.createdAt <= this.#staleLockMs || this.#processIsAlive(owner.pid)) {
        return;
      }
      const quarantinePath = `${this.#lockPath}.stale-${owner.token}`;
      try {
        await rename(this.#lockPath, quarantinePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return;
        }
        throw error;
      }
      await rm(quarantinePath, { recursive: true, force: true });
    } finally {
      await this.#releaseOwnedDirectory(reclaimPath, reclaimOwner);
    }
  }

  async #tryRecoverStaleReclaimGuard(reclaimPath: string): Promise<void> {
    let owner: LockOwner;
    try {
      owner = lockOwnerSchema.parse(
        JSON.parse(await readFile(`${reclaimPath}/owner.json`, 'utf8')),
      );
    } catch {
      return;
    }
    if (this.#now() - owner.createdAt <= this.#staleLockMs || this.#processIsAlive(owner.pid)) {
      return;
    }
    const tombstonePath = `${reclaimPath}.stale-${owner.token}`;
    try {
      await rename(reclaimPath, tombstonePath);
    } catch (error) {
      if (isAlreadyExistsError(error) || (error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }
  }

  async #releaseLock(owner: LockOwner): Promise<void> {
    await this.#releaseOwnedDirectory(this.#lockPath, owner);
  }

  async #releaseOwnedDirectory(path: string, owner: LockOwner): Promise<void> {
    let currentOwner: LockOwner;
    try {
      currentOwner = lockOwnerSchema.parse(
        JSON.parse(await readFile(`${path}/owner.json`, 'utf8')),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }
    if (currentOwner.token !== owner.token) {
      throw new Error('Local intercom state lock ownership changed unexpectedly');
    }
    await rm(path, { recursive: true, force: true });
  }
}

function isAlreadyExistsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EEXIST' || code === 'ENOTEMPTY';
}

async function validateRegisteredEndpoint(value: unknown): Promise<RegisteredEndpoint> {
  const endpoint = registeredEndpointSchema.parse(value);
  await validateEndpointCandidate({ ...endpoint, source: 'registered' });
  return endpoint;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
