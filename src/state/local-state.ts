import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  assertMatchingDeliveryRequestDigest,
  deliveryRecordSchema,
  MAX_TTL_MS,
  type DeliveryRecord,
  type DeliveryReservation,
  type DeliverySettlement,
  type ReserveDeliveryInput,
} from '../domain/delivery.js';
import {
  endpointCandidateSchema,
  endpointIdSchema,
  validateEndpointId,
  validateEndpointCandidate,
} from '../domain/endpoints.js';
import {
  validateNonBlankString,
  validatePositiveSafeInteger,
  validateThreadId,
} from '../domain/primitives.js';
import { removeReleasedDirectory } from './local-state-lock-effects.js';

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

export const localStateV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    endpoints: z.array(registeredEndpointSchema).max(MAX_REGISTERED_ENDPOINTS),
    deliveries: z.array(deliveryRecordSchema).max(10_000),
  })
  .superRefine((state, context) => {
    const messageIds = new Set<string>();
    for (const [index, delivery] of state.deliveries.entries()) {
      if (messageIds.has(delivery.messageId)) {
        context.addIssue({
          code: 'custom',
          message: 'Delivery message ids must be unique',
          path: ['deliveries', index, 'messageId'],
        });
      }
      messageIds.add(delivery.messageId);
    }
  });

export type RegisteredEndpoint = z.infer<typeof registeredEndpointSchema>;
export type LocalStateV1 = z.infer<typeof localStateV1Schema>;
export type LocalStateV2 = z.infer<typeof localStateV2Schema>;
export type LocalState = LocalStateV1 | LocalStateV2;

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

  public async read(): Promise<LocalState> {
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
      if (
        state.schemaVersion === 2 &&
        state.deliveries.some(
          (delivery) =>
            delivery.senderEndpointId === validatedEndpointId ||
            delivery.targetEndpointId === validatedEndpointId,
        )
      ) {
        throw new Error('Registered endpoint is referenced by a delivery receipt');
      }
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

  public async reserveDelivery(input: ReserveDeliveryInput): Promise<DeliveryReservation> {
    const validated = validateReserveDeliveryInput(input);
    return this.#withLock(async () => {
      const current = await this.#readUnlocked();
      const state: LocalStateV2 =
        current.schemaVersion === 1
          ? { schemaVersion: 2, endpoints: current.endpoints, deliveries: [] }
          : current;
      const existingIndex = state.deliveries.findIndex(
        (delivery) => delivery.messageId === validated.messageId,
      );
      const existing = state.deliveries[existingIndex];
      if (existing !== undefined) {
        assertMatchingDeliveryRequestDigest(existing.requestDigest, validated.requestDigest);
        if (existing.status === 'delivered' || existing.status === 'rejected') {
          return { kind: 'settled', record: existing };
        }
        if (existing.status === 'prepared' && Date.parse(existing.leaseExpiresAt) > validated.now) {
          return { kind: 'contender', record: existing };
        }
        if (existing.status === 'unknown' && !validated.retryUnknown) {
          return { kind: 'settled', record: existing };
        }

        const abandoned = existing.status === 'prepared';
        if ((existing.status === 'unknown' || abandoned) && !validated.retryUnknown) {
          const unknown = abandoned
            ? settleRecord(existing, validated.now, { status: 'unknown', reason: 'ambiguous' })
            : existing;
          if (abandoned) {
            await this.#writeUnlocked(replaceDelivery(state, existingIndex, unknown));
          }
          return { kind: 'settled', record: unknown };
        }
        if (validated.now >= Date.parse(existing.expiresAt)) {
          const rejected = settleRecord(existing, validated.now, {
            status: 'rejected',
            reason: 'expired',
          });
          await this.#writeUnlocked(replaceDelivery(state, existingIndex, rejected));
          return { kind: 'settled', record: rejected };
        }
        const leaseOwner = randomUUID();
        const prepared = deliveryRecordSchema.parse({
          ...existing,
          status: 'prepared',
          attempt: existing.attempt + 1,
          updatedAt: new Date(validated.now).toISOString(),
          leaseOwner,
          leaseExpiresAt: new Date(validated.now + validated.leaseMs).toISOString(),
        });
        await this.#writeUnlocked(replaceDelivery(state, existingIndex, prepared));
        return { kind: 'owner', record: prepared, leaseOwner };
      }

      const leaseOwner = randomUUID();
      const sentAt = new Date(validated.now).toISOString();
      const prepared = deliveryRecordSchema.parse({
        messageId: validated.messageId,
        requestDigest: validated.requestDigest,
        senderEndpointId: validated.senderEndpointId,
        senderThreadId: validated.senderThreadId,
        targetEndpointId: validated.targetEndpointId,
        targetThreadId: validated.targetThreadId,
        sentAt,
        expiresAt: new Date(validated.now + validated.ttlMs).toISOString(),
        ttlMs: validated.ttlMs,
        status: 'prepared',
        attempt: 1,
        updatedAt: sentAt,
        leaseOwner,
        leaseExpiresAt: new Date(validated.now + validated.leaseMs).toISOString(),
      });
      await this.#writeUnlocked({ ...state, deliveries: [...state.deliveries, prepared] });
      return { kind: 'owner', record: prepared, leaseOwner };
    });
  }

  public async getDelivery(messageId: string): Promise<DeliveryRecord | undefined> {
    const validatedMessageId = z.uuid().parse(messageId);
    const state = await this.read();
    return state.schemaVersion === 1
      ? undefined
      : state.deliveries.find((delivery) => delivery.messageId === validatedMessageId);
  }

  public async settleDelivery(
    messageId: string,
    leaseOwner: string,
    settlement: DeliverySettlement,
    now: number,
  ): Promise<DeliveryRecord> {
    const validatedMessageId = z.uuid().parse(messageId);
    const validatedLeaseOwner = z.uuid().parse(leaseOwner);
    if (!Number.isFinite(now) || now < 0) {
      throw new Error('Settlement time is invalid');
    }
    return this.#withLock(async () => {
      const state = await this.#readUnlocked();
      if (state.schemaVersion !== 2) {
        throw new Error('Delivery reservation does not exist');
      }
      const index = state.deliveries.findIndex(
        (delivery) => delivery.messageId === validatedMessageId,
      );
      const record = state.deliveries[index];
      if (
        record === undefined ||
        record.status !== 'prepared' ||
        record.leaseOwner !== validatedLeaseOwner
      ) {
        throw new Error('Delivery reservation ownership changed');
      }
      const settled = settleRecord(record, now, settlement);
      await this.#writeUnlocked(replaceDelivery(state, index, settled));
      return settled;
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

  async #readUnlocked(): Promise<LocalState> {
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
    if (!version.success || ![1, 2].includes(version.data.schemaVersion)) {
      throw new Error('Unsupported local intercom state schema version');
    }
    const state =
      version.data.schemaVersion === 1
        ? localStateV1Schema.parse(parsed)
        : localStateV2Schema.parse(parsed);
    await Promise.all(state.endpoints.map((endpoint) => validateRegisteredEndpoint(endpoint)));
    return state;
  }

  async #writeUnlocked(state: LocalState): Promise<void> {
    const validatedState =
      state.schemaVersion === 1 ? localStateV1Schema.parse(state) : localStateV2Schema.parse(state);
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
    const releasedPath = `${path}.released-${owner.token}`;
    try {
      await rename(path, releasedPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }
    await removeReleasedDirectory(this, releasedPath);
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

function validateReserveDeliveryInput(input: ReserveDeliveryInput): ReserveDeliveryInput {
  const ttlMs = validatePositiveSafeInteger(input.ttlMs, 'Delivery TTL');
  if (ttlMs > MAX_TTL_MS) {
    throw new Error(`Delivery TTL must not exceed ${MAX_TTL_MS}ms`);
  }
  return {
    messageId: z.uuid().parse(input.messageId),
    requestDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(input.requestDigest),
    senderEndpointId: validateEndpointId(input.senderEndpointId, 'Sender endpoint id'),
    senderThreadId: validateThreadId(input.senderThreadId, 'Sender thread id'),
    targetEndpointId: validateEndpointId(input.targetEndpointId, 'Target endpoint id'),
    targetThreadId: validateThreadId(input.targetThreadId, 'Target thread id'),
    ttlMs,
    now: z.number().nonnegative().finite().parse(input.now),
    leaseMs: validatePositiveSafeInteger(input.leaseMs, 'Delivery lease'),
    retryUnknown: z.boolean().parse(input.retryUnknown),
  };
}

function replaceDelivery(state: LocalStateV2, index: number, record: DeliveryRecord): LocalStateV2 {
  return {
    ...state,
    deliveries: state.deliveries.map((delivery, candidateIndex) =>
      candidateIndex === index ? record : delivery,
    ),
  };
}

function settleRecord(
  record: DeliveryRecord,
  now: number,
  settlement: DeliverySettlement,
): DeliveryRecord {
  const base = {
    messageId: record.messageId,
    requestDigest: record.requestDigest,
    senderEndpointId: record.senderEndpointId,
    senderThreadId: record.senderThreadId,
    targetEndpointId: record.targetEndpointId,
    targetThreadId: record.targetThreadId,
    sentAt: record.sentAt,
    expiresAt: record.expiresAt,
    ttlMs: record.ttlMs,
    attempt: record.attempt,
    updatedAt: new Date(now).toISOString(),
  };
  if (settlement.status === 'delivered') {
    if (settlement.targetThreadId !== record.targetThreadId) {
      throw new Error(
        'App-server acknowledgment target does not match the reserved delivery target',
      );
    }
    return deliveryRecordSchema.parse({
      ...base,
      status: 'delivered',
      acceptedBy: settlement.acceptedBy,
      turnId: settlement.turnId,
    });
  }
  return deliveryRecordSchema.parse({
    ...base,
    status: settlement.status,
    reason: settlement.reason,
  });
}
