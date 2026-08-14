import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { toRegisteredEndpoint } from '../../src/core/discover-sessions.js';
import { createEndpointCandidate, endpointIdForCanonicalPath } from '../../src/domain/endpoints.js';
import {
  LocalStateStore,
  MAX_REGISTERED_ENDPOINTS,
  type RegisteredEndpoint,
} from '../../src/state/local-state.js';

const temporaryDirectories: string[] = [];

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
