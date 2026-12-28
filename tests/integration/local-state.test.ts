import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPeerSummaries } from '../../src/core/address-book.js';
import { toRegisteredEndpoint } from '../../src/core/discover-sessions.js';
import { findPeers } from '../../src/domain/contacts.js';
import { MAX_TTL_MS } from '../../src/domain/delivery.js';
import { createEndpointCandidate, endpointIdForCanonicalPath } from '../../src/domain/endpoints.js';
import {
  LocalStateStore,
  MAX_REGISTERED_ENDPOINTS,
  type RegisteredEndpoint,
} from '../../src/state/local-state.js';
import { createLocalStateStoreForTesting } from '../../src/state/local-state-testing.js';

const temporaryDirectories: string[] = [];
const messageId = 'abcdefab-1234-4abc-8abc-123456abcdef';
const CONTACT_REFRESH_PERFORMANCE_LIMIT_MS = 1_000;

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('private local endpoint state', () => {
  it('persists endpoint-only schema v1 with user-only permissions', async () => {
    const statePath = await createStatePath();
    const store = new LocalStateStore(statePath);
    const endpoint = await endpointFixture(statePath, 'first.sock', 'first');

    await store.addEndpoint(endpoint);

    expect(JSON.parse(await readFile(statePath, 'utf8'))).toEqual({
      schemaVersion: 1,
      endpoints: [endpoint],
    });
    expect((await stat(dirname(statePath))).mode & 0o777).toBe(0o700);
    expect((await stat(statePath)).mode & 0o777).toBe(0o600);
  });

  it('retains independent endpoint additions from concurrent store instances', async () => {
    const statePath = await createStatePath();
    const first = await endpointFixture(statePath, 'first.sock', 'first');
    const second = await endpointFixture(statePath, 'second.sock', 'second');

    await Promise.all([
      new LocalStateStore(statePath).addEndpoint(first),
      new LocalStateStore(statePath).addEndpoint(second),
    ]);

    const endpoints = await new LocalStateStore(statePath).listEndpoints();
    expect(new Set(endpoints.map((endpoint) => endpoint.endpointId))).toEqual(
      new Set([first.endpointId, second.endpointId]),
    );
  });

  it('lets a new owner complete while detached old-lock cleanup is paused', async () => {
    const statePath = await createStatePath();
    const first = await endpointFixture(statePath, 'first.sock', 'first');
    const second = await endpointFixture(statePath, 'second.sock', 'second');
    let observeDetachedCleanup!: () => void;
    const detachedCleanupObserved = new Promise<void>((resolve) => {
      observeDetachedCleanup = resolve;
    });
    let releaseDetachedCleanup!: () => void;
    const detachedCleanupReleased = new Promise<void>((resolve) => {
      releaseDetachedCleanup = resolve;
    });
    let detachedCleanupPath: string | undefined;
    const firstStore = createLocalStateStoreForTesting(statePath, async (path) => {
      detachedCleanupPath = path;
      observeDetachedCleanup();
      await detachedCleanupReleased;
      await rm(path, { recursive: true });
    });
    const firstWrite = firstStore.addEndpoint(first);
    await detachedCleanupObserved;
    let secondClock = 0;
    const secondStore = new LocalStateStore(statePath, {
      now: () => secondClock,
      sleep: async (milliseconds) => {
        secondClock += milliseconds;
      },
      lockTimeoutMs: 3,
      retryDelayMs: 1,
    });

    try {
      await expect(secondStore.addEndpoint(second)).resolves.toEqual(second);
    } finally {
      releaseDetachedCleanup();
      await expect(firstWrite).resolves.toEqual(first);
    }

    expect(
      new Set((await secondStore.listEndpoints()).map((endpoint) => endpoint.endpointId)),
    ).toEqual(new Set([first.endpointId, second.endpointId]));
    expect(detachedCleanupPath).toMatch(/\.lock\.released-/);
    await expect(stat(detachedCleanupPath ?? '')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('recovers a bounded stale lock owned by a dead process', async () => {
    const statePath = await createStatePath();
    const lockPath = `${statePath}.lock`;
    await mkdir(lockPath, { recursive: true, mode: 0o700 });
    await writeFile(
      join(lockPath, 'owner.json'),
      `${JSON.stringify({ token: randomUUID(), pid: 999_999_999, createdAt: 0 })}\n`,
      { mode: 0o600 },
    );
    const store = new LocalStateStore(statePath, {
      staleLockMs: 1,
      retryDelayMs: 1,
      processIsAlive: () => false,
    });

    await expect(store.read()).resolves.toEqual({ schemaVersion: 1, endpoints: [] });
    await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not reclaim a stale-looking lock while its owner process is alive', async () => {
    const statePath = await createStatePath();
    const lockPath = `${statePath}.lock`;
    const owner = { token: randomUUID(), pid: process.pid, createdAt: 0 };
    await mkdir(lockPath, { recursive: true, mode: 0o700 });
    await writeFile(join(lockPath, 'owner.json'), `${JSON.stringify(owner)}\n`, { mode: 0o600 });
    let clock = 100;
    const store = new LocalStateStore(statePath, {
      now: () => clock,
      sleep: async (milliseconds) => {
        clock += milliseconds;
      },
      processIsAlive: () => true,
      lockTimeoutMs: 3,
      staleLockMs: 1,
      retryDelayMs: 1,
    });

    await expect(store.read()).rejects.toThrow('Local intercom state is busy');
    expect(JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8'))).toEqual(owner);
  });

  it('recovers a stale main lock after its owned reclaim guard process dies', async () => {
    const statePath = await createStatePath();
    const lockPath = `${statePath}.lock`;
    const reclaimPath = `${lockPath}.reclaim`;
    const mainOwner = { token: randomUUID(), pid: 999_999_998, createdAt: 0 };
    const reclaimOwner = { token: randomUUID(), pid: 999_999_999, createdAt: 0 };
    await mkdir(lockPath, { recursive: true, mode: 0o700 });
    await writeFile(join(lockPath, 'owner.json'), `${JSON.stringify(mainOwner)}\n`, {
      mode: 0o600,
    });
    await mkdir(reclaimPath, { mode: 0o700 });
    await writeFile(join(reclaimPath, 'owner.json'), `${JSON.stringify(reclaimOwner)}\n`, {
      mode: 0o600,
    });
    let clock = 100;
    const store = new LocalStateStore(statePath, {
      now: () => clock,
      sleep: async (milliseconds) => {
        clock += milliseconds;
      },
      processIsAlive: () => false,
      lockTimeoutMs: 5,
      staleLockMs: 1,
      retryDelayMs: 1,
    });

    await expect(store.read()).resolves.toEqual({ schemaVersion: 1, endpoints: [] });
    await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(reclaimPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      JSON.parse(await readFile(`${reclaimPath}.stale-${reclaimOwner.token}/owner.json`, 'utf8')),
    ).toEqual(reclaimOwner);
  });

  it('does not remove an owned reclaim guard while its process is alive', async () => {
    const statePath = await createStatePath();
    const lockPath = `${statePath}.lock`;
    const reclaimPath = `${lockPath}.reclaim`;
    const mainOwner = { token: randomUUID(), pid: 999_999_999, createdAt: 0 };
    const reclaimOwner = { token: randomUUID(), pid: process.pid, createdAt: 0 };
    await mkdir(lockPath, { recursive: true, mode: 0o700 });
    await writeFile(join(lockPath, 'owner.json'), `${JSON.stringify(mainOwner)}\n`, {
      mode: 0o600,
    });
    await mkdir(reclaimPath, { mode: 0o700 });
    await writeFile(join(reclaimPath, 'owner.json'), `${JSON.stringify(reclaimOwner)}\n`, {
      mode: 0o600,
    });
    let clock = 100;
    const store = new LocalStateStore(statePath, {
      now: () => clock,
      sleep: async (milliseconds) => {
        clock += milliseconds;
      },
      processIsAlive: (pid) => pid === process.pid,
      lockTimeoutMs: 3,
      staleLockMs: 1,
      retryDelayMs: 1,
    });

    await expect(store.read()).rejects.toThrow('Local intercom state is busy');
    expect(JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8'))).toEqual(mainOwner);
    expect(JSON.parse(await readFile(join(reclaimPath, 'owner.json'), 'utf8'))).toEqual(
      reclaimOwner,
    );
  });

  it('rejects an unknown future schema without overwriting its bytes', async () => {
    const statePath = await createStatePath();
    const futureState = '{"schemaVersion":99,"endpoints":[],"future":true}\n';
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, futureState, { mode: 0o600 });

    const store = new LocalStateStore(statePath);
    await expect(store.addEndpoint(await endpointFixture(statePath, 'first.sock'))).rejects.toThrow(
      'Unsupported local intercom state schema version',
    );
    expect(await readFile(statePath, 'utf8')).toBe(futureState);
  });

  it('rejects impossible v2 delivery anchors without overwriting their bytes', async () => {
    const statePath = await createStatePath();
    const impossibleState = `${JSON.stringify({
      schemaVersion: 2,
      endpoints: [],
      deliveries: [
        {
          messageId: '11111111-1111-4111-8111-111111111111',
          requestDigest: 'a'.repeat(64),
          senderEndpointId: 'ep_1234567890123456789012',
          senderThreadId: 'thread-sender',
          targetEndpointId: 'ep_abcdefghijklmnopqrstuv',
          targetThreadId: 'thread-target',
          sentAt: '2026-08-15T00:00:01.000Z',
          expiresAt: '2026-08-15T00:00:00.000Z',
          ttlMs: 1_000,
          attempt: 1,
          updatedAt: '2026-08-15T00:00:01.000Z',
          status: 'unknown',
          reason: 'ambiguous',
        },
      ],
    })}\n`;
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, impossibleState, { mode: 0o600 });

    await expect(new LocalStateStore(statePath).read()).rejects.toThrow(
      'Delivery expiry must equal sentAt plus TTL',
    );
    expect(await readFile(statePath, 'utf8')).toBe(impossibleState);
  });

  it('enforces the public TTL ceiling at the reservation boundary', async () => {
    const maximumStatePath = await createStatePath();
    const maximum = await new LocalStateStore(maximumStatePath).reserveDelivery(
      reserveDeliveryFixture(MAX_TTL_MS),
    );
    expect(maximum).toMatchObject({
      kind: 'owner',
      record: { ttlMs: MAX_TTL_MS },
    });

    const overLimitStatePath = await createStatePath();
    await expect(
      new LocalStateStore(overLimitStatePath).reserveDelivery(
        reserveDeliveryFixture(MAX_TTL_MS + 1),
      ),
    ).rejects.toThrow(`Delivery TTL must not exceed ${MAX_TTL_MS}ms`);
    await expect(stat(overLimitStatePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects an over-limit TTL in persisted v2 state without overwriting its bytes', async () => {
    const statePath = await createStatePath();
    const overLimitState = `${JSON.stringify({
      schemaVersion: 2,
      endpoints: [],
      deliveries: [deliveryRecordFixture({ ttlMs: MAX_TTL_MS + 1 })],
    })}\n`;
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, overLimitState, { mode: 0o600 });

    await expect(new LocalStateStore(statePath).read()).rejects.toThrow();
    expect(await readFile(statePath, 'utf8')).toBe(overLimitState);
  });

  it('shares a new reservation across UUID spellings and rejects a changed request', async () => {
    const store = new LocalStateStore(await createStatePath());
    const input = { ...reserveDeliveryFixture(1_000), messageId };
    const original = await store.reserveDelivery({ ...input, messageId: messageId.toUpperCase() });
    expect(original).toMatchObject({ kind: 'owner', record: { messageId } });
    await expect(store.reserveDelivery(input)).resolves.toEqual({
      kind: 'contender',
      record: original.record,
    });
    await expect(
      store.reserveDelivery({ ...input, requestDigest: 'b'.repeat(64) }),
    ).rejects.toThrow('different delivery request');
  });

  it('looks up, settles and deduplicates a legacy UUID without changing its spelling', async () => {
    const statePath = await createStatePath();
    const original = preparedDeliveryRecordFixture({ messageId: messageId.toUpperCase() });
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(
      statePath,
      JSON.stringify({ schemaVersion: 2, endpoints: [], deliveries: [original] }),
      { mode: 0o600 },
    );
    const store = new LocalStateStore(statePath);
    await expect(store.getDelivery(messageId)).resolves.toEqual(original);
    const settled = await store.settleDelivery(
      messageId,
      original.leaseOwner,
      { status: 'unknown', reason: 'ambiguous' },
      1,
    );
    expect(settled.messageId).toBe(messageId.toUpperCase());
    const input = { ...reserveDeliveryFixture(1_000), messageId };
    await expect(store.reserveDelivery(input)).resolves.toEqual({
      kind: 'settled',
      record: settled,
    });
    await expect(store.read()).resolves.toMatchObject({ deliveries: [settled] });
  });

  it.each([2, 3])('blocks a UUID case collision in v%i without writing', async (schemaVersion) => {
    const statePath = await createStatePath();
    const bytes = JSON.stringify({
      schemaVersion,
      endpoints: [],
      deliveries: [
        deliveryRecordFixture({ messageId }),
        deliveryRecordFixture({ messageId: messageId.toUpperCase() }),
      ],
      ...(schemaVersion === 3 ? { contacts: [] } : {}),
    });
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, bytes, { mode: 0o600 });
    const store = new LocalStateStore(statePath);
    await expect(store.reserveDelivery(reserveDeliveryFixture(1_000))).rejects.toThrow(
      'Delivery message ids must be unique',
    );
    expect(await readFile(statePath, 'utf8')).toBe(bytes);
  });

  it('rejects duplicate persisted delivery message ids without overwriting their bytes', async () => {
    const statePath = await createStatePath();
    const duplicateState = `${JSON.stringify({
      schemaVersion: 2,
      endpoints: [],
      deliveries: [
        deliveryRecordFixture(),
        deliveryRecordFixture({ requestDigest: 'b'.repeat(64) }),
      ],
    })}\n`;
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, duplicateState, { mode: 0o600 });

    await expect(new LocalStateStore(statePath).read()).rejects.toThrow(
      'Delivery message ids must be unique',
    );
    expect(await readFile(statePath, 'utf8')).toBe(duplicateState);
  });

  it('rejects relative and existing-symlink endpoint writes without changing state', async () => {
    const statePath = await createStatePath();
    const store = new LocalStateStore(statePath);
    await store.addEndpoint(await endpointFixture(statePath, 'valid.sock'));
    const before = await readFile(statePath, 'utf8');
    const relativeEndpoint: RegisteredEndpoint = {
      endpointId: endpointIdForCanonicalPath('relative.sock'),
      socketPath: 'relative.sock',
      addedAt: '2026-08-15T00:00:00.000Z',
    };
    const socketDirectory = join(dirname(dirname(statePath)), 'fake-sockets');
    const realSocketPath = join(socketDirectory, 'real.sock');
    const aliasSocketPath = join(socketDirectory, 'alias.sock');
    await mkdir(socketDirectory, { recursive: true });
    await writeFile(realSocketPath, 'test-only');
    await symlink(realSocketPath, aliasSocketPath);
    const symlinkEndpoint: RegisteredEndpoint = {
      endpointId: endpointIdForCanonicalPath(aliasSocketPath),
      socketPath: aliasSocketPath,
      addedAt: '2026-08-15T00:00:00.000Z',
    };

    await expect(store.addEndpoint(relativeEndpoint)).rejects.toThrow();
    await expect(store.addEndpoint(symlinkEndpoint)).rejects.toThrow(
      'Endpoint candidate socket path is not canonical',
    );
    await expect(
      toRegisteredEndpoint({ ...relativeEndpoint, source: 'registered' }),
    ).rejects.toThrow('Endpoint candidate is invalid');
    expect(await readFile(statePath, 'utf8')).toBe(before);
  });

  it('rejects a noncanonical endpoint already present in state without overwriting it', async () => {
    const statePath = await createStatePath();
    const invalidState = `${JSON.stringify({
      schemaVersion: 1,
      endpoints: [
        {
          endpointId: endpointIdForCanonicalPath('relative.sock'),
          socketPath: 'relative.sock',
          addedAt: '2026-08-15T00:00:00.000Z',
        },
      ],
    })}\n`;
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, invalidState, { mode: 0o600 });

    await expect(new LocalStateStore(statePath).read()).rejects.toThrow(
      'Registered endpoint is invalid',
    );
    expect(await readFile(statePath, 'utf8')).toBe(invalidState);
  });

  it('updates labels idempotently and removes only the selected endpoint', async () => {
    const statePath = await createStatePath();
    const store = new LocalStateStore(statePath);
    const first = await endpointFixture(statePath, 'first.sock', 'old');
    const second = await endpointFixture(statePath, 'second.sock', 'second');
    await store.addEndpoint(first);
    await store.addEndpoint(second);

    const updated = await store.addEndpoint({ ...first, label: 'new' });
    expect(updated.label).toBe('new');
    await expect(store.removeEndpoint(first.endpointId)).resolves.toBe(true);
    await expect(store.removeEndpoint(first.endpointId)).resolves.toBe(false);
    await expect(store.listEndpoints()).resolves.toEqual([second]);
  });

  it('rejects a new endpoint when the bounded registry is full without changing state', async () => {
    const statePath = await createStatePath();
    const endpoints = await Promise.all(
      Array.from({ length: MAX_REGISTERED_ENDPOINTS }, (_, index) =>
        endpointFixture(statePath, `registered-${index}.sock`),
      ),
    );
    await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
    await writeFile(statePath, `${JSON.stringify({ schemaVersion: 1, endpoints })}\n`, {
      mode: 0o600,
    });
    const before = await readFile(statePath, 'utf8');

    await expect(
      new LocalStateStore(statePath).addEndpoint(
        await endpointFixture(statePath, 'one-too-many.sock'),
      ),
    ).rejects.toThrow(`Endpoint registry is limited to ${MAX_REGISTERED_ENDPOINTS} entries`);
    expect(await readFile(statePath, 'utf8')).toBe(before);
  });

  it('migrates endpoint-only v1 state through v2 to v3 on the first contact write', async () => {
    const statePath = await createStatePath();
    const endpoint = await endpointFixture(statePath, 'contact.sock');
    const store = new LocalStateStore(statePath);
    await store.addEndpoint(endpoint);

    await store.addContact({
      alias: 'REPORT-Agent',
      endpointId: endpoint.endpointId,
      threadId: 'thread-report',
      project: 'reports',
    });

    expect(await store.read()).toEqual({
      schemaVersion: 3,
      endpoints: [endpoint],
      deliveries: [],
      contacts: [
        {
          alias: 'report-agent',
          endpointId: endpoint.endpointId,
          threadId: 'thread-report',
          project: 'reports',
        },
      ],
    });
    expect((await stat(statePath)).mode & 0o777).toBe(0o600);
  });

  it('preserves complete v2 delivery records byte-for-value when migrating to v3', async () => {
    const statePath = await createStatePath();
    const endpoint = await endpointFixture(statePath, 'contact.sock');
    const delivery = preparedDeliveryRecordFixture({
      senderEndpointId: endpoint.endpointId,
    });
    await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
    await writeFile(
      statePath,
      `${JSON.stringify({ schemaVersion: 2, endpoints: [endpoint], deliveries: [delivery] })}\n`,
      { mode: 0o600 },
    );

    const store = new LocalStateStore(statePath);
    await store.addContact({
      alias: 'sender',
      endpointId: endpoint.endpointId,
      threadId: 'thread-sender',
    });

    const migrated = await store.read();
    expect(migrated).toMatchObject({ schemaVersion: 3, endpoints: [endpoint] });
    expect(migrated.schemaVersion === 3 ? migrated.deliveries : []).toEqual([delivery]);
  });

  it('rejects address and UUID aliases on add and rename without writing', async () => {
    const statePath = await createStatePath();
    const endpoint = await endpointFixture(statePath, 'first.sock');
    const store = new LocalStateStore(statePath);
    await store.addEndpoint(endpoint);
    await store.addContact({ alias: 'safe', endpointId: endpoint.endpointId, threadId: 'first' });
    const before = await readFile(statePath, 'utf8');
    for (const alias of [messageId.toUpperCase(), `${endpoint.endpointId}:thread`]) {
      await expect(
        store.addContact({ alias, endpointId: endpoint.endpointId, threadId: 'other' }),
      ).rejects.toThrow('cannot be a session address or UUID');
      await expect(store.renameContact('safe', alias)).rejects.toThrow(
        'cannot be a session address or UUID',
      );
    }
    expect(await readFile(statePath, 'utf8')).toBe(before);
  });

  it('ignores address fragments in a legacy alias when looking up a thread or address', () => {
    const endpointId = 'ep_Abcdefghijklmnopqrstuv';
    const address = `${endpointId}:${messageId}`;
    const peers = buildPeerSummaries(
      [],
      [
        { alias: `${address.toLowerCase()}-old`, endpointId, threadId: 'other' },
        { alias: 'safe', endpointId, threadId: messageId },
      ],
    );
    for (const query of [messageId, address]) {
      expect(findPeers(query, peers)).toMatchObject({ kind: 'one', matches: [{ address }] });
    }
  });

  it.each([messageId.toUpperCase(), `ep_Abcdefghijklmnopqrstuv:${messageId}`])(
    'keeps a legacy alias %s repairable without redirecting find',
    async (alias) => {
      const statePath = await createStatePath();
      const endpoint = await endpointFixture(statePath, 'first.sock');
      const contacts = [
        { alias: alias.toLowerCase(), endpointId: endpoint.endpointId, threadId: 'other' },
        {
          alias: 'ep_1234567890123456789012:old',
          endpointId: endpoint.endpointId,
          threadId: 'old',
        },
      ];
      await mkdir(dirname(statePath), { recursive: true });
      await writeFile(
        statePath,
        JSON.stringify({ schemaVersion: 3, endpoints: [endpoint], deliveries: [], contacts }),
        { mode: 0o600 },
      );
      const store = new LocalStateStore(statePath);
      const peers = buildPeerSummaries([], await store.listContacts());
      expect(() => findPeers(alias, peers)).toThrow('cannot be a session address or UUID');
      await expect(store.renameContact(alias, 'safe')).resolves.toMatchObject({ alias: 'safe' });
      await expect(store.removeContact('ep_1234567890123456789012:old')).resolves.toBe(true);
    },
  );

  it('requires explicit rename and never rebinds aliases or canonical addresses', async () => {
    const statePath = await createStatePath();
    const first = await endpointFixture(statePath, 'first-contact.sock');
    const second = await endpointFixture(statePath, 'second-contact.sock');
    const store = new LocalStateStore(statePath);
    await store.addEndpoint(first);
    await store.addEndpoint(second);
    await store.addContact({
      alias: 'report',
      endpointId: first.endpointId,
      threadId: 'thread-one',
    });

    await expect(
      store.addContact({ alias: 'REPORT', endpointId: second.endpointId, threadId: 'thread-two' }),
    ).rejects.toThrow('already assigned');
    await expect(
      store.addContact({ alias: 'other', endpointId: first.endpointId, threadId: 'thread-one' }),
    ).rejects.toThrow('rename it explicitly');
    await expect(store.renameContact('REPORT', 'Primary')).resolves.toMatchObject({
      alias: 'primary',
      endpointId: first.endpointId,
      threadId: 'thread-one',
    });
    await expect(store.removeContact('PRIMARY')).resolves.toBe(true);
    await expect(store.listContacts()).resolves.toEqual([]);
  });

  it('retains concurrent contact additions and refreshes metadata without changing aliases', async () => {
    const statePath = await createStatePath();
    const first = await endpointFixture(statePath, 'first-contact.sock');
    const second = await endpointFixture(statePath, 'second-contact.sock');
    const seed = new LocalStateStore(statePath);
    await seed.addEndpoint(first);
    await seed.addEndpoint(second);

    await Promise.all([
      new LocalStateStore(statePath).addContact({
        alias: 'First',
        endpointId: first.endpointId,
        threadId: 'thread-one',
        displayLabel: 'Old label',
      }),
      new LocalStateStore(statePath).addContact({
        alias: 'Second',
        endpointId: second.endpointId,
        threadId: 'thread-two',
      }),
    ]);
    await seed.refreshContacts([
      {
        endpointId: first.endpointId,
        threadId: 'thread-one',
        project: 'reports',
        displayLabel: 'Current label',
        lastSeenAt: '2026-08-15T12:00:00.000Z',
      },
    ]);

    expect(await seed.listContacts()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          alias: 'first',
          project: 'reports',
          displayLabel: 'Current label',
          lastSeenAt: '2026-08-15T12:00:00.000Z',
        }),
        expect.objectContaining({ alias: 'second', threadId: 'thread-two' }),
      ]),
    );
  });

  it('keeps the first metadata observation when a canonical address is duplicated', async () => {
    const statePath = await createStatePath();
    const endpoint = await endpointFixture(statePath, 'duplicate-observation.sock');
    const store = new LocalStateStore(statePath);
    await store.addEndpoint(endpoint);
    await store.addContact({
      alias: 'report',
      endpointId: endpoint.endpointId,
      threadId: 'thread-report',
    });

    await store.refreshContacts([
      {
        endpointId: endpoint.endpointId,
        threadId: 'thread-report',
        project: 'first-project',
        displayLabel: 'First label',
        lastSeenAt: '2026-08-15T12:00:00.000Z',
      },
      {
        endpointId: endpoint.endpointId,
        threadId: 'thread-report',
        project: 'second-project',
        displayLabel: 'Second label',
        lastSeenAt: '2026-08-15T13:00:00.000Z',
      },
    ]);

    await expect(store.getContact('report')).resolves.toMatchObject({
      project: 'first-project',
      displayLabel: 'First label',
      lastSeenAt: '2026-08-15T12:00:00.000Z',
    });
  });

  it('refreshes representative large contact and observation sets within the linear-time threshold', async () => {
    const statePath = await createStatePath();
    const endpoint = await endpointFixture(statePath, 'large-refresh.sock');
    const contacts = Array.from({ length: 4_000 }, (_, index) => ({
      alias: `agent-${index}`,
      endpointId: endpoint.endpointId,
      threadId: `thread-contact-${index}`,
    }));
    const observations = [
      ...Array.from({ length: 36_000 }, (_, index) => ({
        endpointId: endpoint.endpointId,
        threadId: `thread-unmatched-${index}`,
      })),
      ...contacts.map((contact) => ({
        endpointId: contact.endpointId,
        threadId: contact.threadId,
        displayLabel: 'Current label',
      })),
    ];
    await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
    await writeFile(
      statePath,
      `${JSON.stringify({ schemaVersion: 3, endpoints: [endpoint], deliveries: [], contacts })}\n`,
      { mode: 0o600 },
    );
    const store = new LocalStateStore(statePath);

    const startedAt = performance.now();
    await store.refreshContacts(observations);
    const durationMs = performance.now() - startedAt;

    expect(durationMs).toBeLessThan(CONTACT_REFRESH_PERFORMANCE_LIMIT_MS);
    const refreshed = await store.listContacts();
    expect(refreshed).toHaveLength(contacts.length);
    expect(refreshed[0]).toMatchObject({ alias: 'agent-0', displayLabel: 'Current label' });
    expect(refreshed.at(-1)).toMatchObject({
      alias: 'agent-3999',
      displayLabel: 'Current label',
    });
  });

  it('rejects contact-referenced endpoint removal without changing v3 bytes', async () => {
    const statePath = await createStatePath();
    const endpoint = await endpointFixture(statePath, 'contact.sock');
    const store = new LocalStateStore(statePath);
    await store.addEndpoint(endpoint);
    await store.addContact({
      alias: 'report',
      endpointId: endpoint.endpointId,
      threadId: 'thread-one',
    });
    const before = await readFile(statePath, 'utf8');

    await expect(store.removeEndpoint(endpoint.endpointId)).rejects.toThrow(
      'referenced by a contact',
    );
    expect(await readFile(statePath, 'utf8')).toBe(before);
    await expect(store.getContact('REPORT')).resolves.toMatchObject({ alias: 'report' });
  });

  it('rejects duplicate aliases and addresses in persisted v3 state without overwrite', async () => {
    const statePath = await createStatePath();
    const endpoint = await endpointFixture(statePath, 'contact.sock');
    const duplicateState = `${JSON.stringify({
      schemaVersion: 3,
      endpoints: [endpoint],
      deliveries: [],
      contacts: [
        { alias: 'duplicate', endpointId: endpoint.endpointId, threadId: 'thread-one' },
        { alias: 'duplicate', endpointId: endpoint.endpointId, threadId: 'thread-two' },
      ],
    })}\n`;
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, duplicateState, { mode: 0o600 });

    await expect(new LocalStateStore(statePath).read()).rejects.toThrow(
      'Contact aliases must be unique',
    );
    expect(await readFile(statePath, 'utf8')).toBe(duplicateState);

    const duplicateAddressState = `${JSON.stringify({
      schemaVersion: 3,
      endpoints: [endpoint],
      deliveries: [],
      contacts: [
        { alias: 'first', endpointId: endpoint.endpointId, threadId: 'thread-one' },
        { alias: 'second', endpointId: endpoint.endpointId, threadId: 'thread-one' },
      ],
    })}\n`;
    await writeFile(statePath, duplicateAddressState, { mode: 0o600 });
    await expect(new LocalStateStore(statePath).read()).rejects.toThrow(
      'Contact addresses must be unique',
    );
    expect(await readFile(statePath, 'utf8')).toBe(duplicateAddressState);
  });
});

async function createStatePath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'agent-session-intercom-state-'));
  temporaryDirectories.push(directory);
  return join(directory, 'codex-home', 'agent-session-intercom', 'state.json');
}

async function endpointFixture(
  statePath: string,
  socketName: string,
  label?: string,
): Promise<RegisteredEndpoint> {
  const candidate = await createEndpointCandidate(
    join(dirname(dirname(statePath)), 'fake-sockets', socketName),
    'registered',
    label,
  );
  return {
    endpointId: candidate.endpointId,
    socketPath: candidate.socketPath,
    addedAt: '2026-08-14T12:00:00.000Z',
    ...(candidate.label === undefined ? {} : { label: candidate.label }),
  };
}

function reserveDeliveryFixture(ttlMs: number) {
  return {
    messageId: '11111111-1111-4111-8111-111111111111',
    requestDigest: 'a'.repeat(64),
    senderEndpointId: 'ep_1234567890123456789012',
    senderThreadId: 'thread-sender',
    targetEndpointId: 'ep_abcdefghijklmnopqrstuv',
    targetThreadId: 'thread-target',
    ttlMs,
    now: 0,
    leaseMs: 1_000,
    retryUnknown: false,
  };
}

function deliveryRecordFixture(overrides: Record<string, unknown> = {}) {
  const ttlMs = typeof overrides.ttlMs === 'number' ? overrides.ttlMs : 1_000;
  return {
    messageId: '11111111-1111-4111-8111-111111111111',
    requestDigest: 'a'.repeat(64),
    senderEndpointId: 'ep_1234567890123456789012',
    senderThreadId: 'thread-sender',
    targetEndpointId: 'ep_abcdefghijklmnopqrstuv',
    targetThreadId: 'thread-target',
    sentAt: '1970-01-01T00:00:00.000Z',
    expiresAt: new Date(ttlMs).toISOString(),
    ttlMs,
    attempt: 1,
    updatedAt: '1970-01-01T00:00:00.000Z',
    status: 'unknown',
    reason: 'ambiguous',
    ...overrides,
  };
}

function preparedDeliveryRecordFixture(overrides: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = { ...deliveryRecordFixture(overrides) };
  delete base.reason;
  return {
    ...base,
    status: 'prepared',
    leaseOwner: '22222222-2222-4222-8222-222222222222',
    leaseExpiresAt: '1970-01-01T00:00:02.000Z',
  };
}
