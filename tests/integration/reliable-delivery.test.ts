import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AppServerClient,
  classifyAppServerDispatchError,
  createEndpointCandidate,
  deliverReliably,
  deliveryRequestDigest,
  dispatchSerializedMessage,
  endpointIdForCanonicalPath,
  intercomEnvelopeV2Schema,
  normalizeDeliveryRequest,
  resolveSource,
  serializeEnvelopeV2,
  type EnvironmentConfig,
  type IntercomEnvelopeV2,
  type ReliableDeliveryOptions,
} from '../../src/index.js';
import { LocalStateStore } from '../../src/state/local-state.js';
import { startFakeAppServer, type FakeAppServer } from '../helpers/fake-app-server.js';

const messageId = '11111111-1111-4111-8111-111111111111';
let root: string;
let statePath: string;
let servers: FakeAppServer[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'agent-session-intercom-delivery-'));
  statePath = join(root, 'state.json');
  servers = [];
});

afterEach(async () => {
  await Promise.all(servers.map((server) => server.close()));
  await rm(root, { recursive: true, force: true });
});

describe('reliable delivery against isolated app-servers', () => {
  it('retries explicit overload and records one delivered receipt', async () => {
    const server = await fake({
      threadStatus: 'idle',
      scriptedResponses: { 'turn/start': [{ errorCode: -32_001 }, 'success'] },
    });
    const delays: number[] = [];

    const result = await deliverReliably({
      ...input(server),
      retryPolicy: { retryCount: 2, initialDelayMs: 10, backoff: 2, jitter: 0 },
      sleep: async (delay) => {
        delays.push(delay);
      },
      jitterSample: () => 0.5,
    });

    expect(result).toMatchObject({ status: 'delivered', attempt: 1, acceptedBy: 'turn/start' });
    expect(delays).toEqual([10]);
    expect(turnRequests(server)).toHaveLength(2);
    expect((await state()).deliveries).toEqual([expect.objectContaining({ status: 'delivered' })]);
    expect((await state()).deliveries[0]).toMatchObject({
      senderThreadId: 'thread-sender',
      targetThreadId: 'thread-target',
    });
    const ledger = await readFile(statePath, 'utf8');
    expect(ledger).not.toContain('test-only delivery message');
    expect(ledger).not.toContain('fake error');
    expect(ledger).not.toContain(server.socketPath);
    const [firstEnvelope, retryEnvelope] = envelopesFromTurnRequests(server);
    expect(retryEnvelope).toMatchObject({
      messageId: firstEnvelope?.messageId,
      sentAt: firstEnvelope?.sentAt,
      expiresAt: firstEnvelope?.expiresAt,
    });
  });

  it('returns the original delivered receipt for a later duplicate without dispatch', async () => {
    const server = await fake({ threadStatus: 'idle' });
    const first = await deliverReliably(input(server));
    const firstTurnCount = turnRequests(server).length;

    const duplicate = await deliverReliably({ ...input(server), now: () => Date.now() + 60_000 });

    expect(duplicate).toEqual(first);
    expect(turnRequests(server)).toHaveLength(firstTurnCount);
  });

  it('rejects changed immutable request material before app-server access', async () => {
    const server = await fake({ threadStatus: 'idle' });
    await deliverReliably(input(server));
    server.requests.length = 0;

    for (const changed of [
      { text: 'changed' },
      { ttlMs: 2_000 },
      { correlationId: 'changed-correlation' },
      { target: { ...input(server).target, endpointId: input(server).sender.address.endpointId } },
      {
        sender: {
          ...input(server).sender,
          address: { ...input(server).sender.address, endpointId: input(server).target.endpointId },
        },
      },
      { target: { ...input(server).target, threadId: 'changed-target-thread' } },
      {
        sender: {
          ...input(server).sender,
          threadId: 'changed-sender-thread',
          address: { ...input(server).sender.address, threadId: 'changed-sender-thread' },
        },
      },
    ]) {
      await expect(deliverReliably({ ...input(server), ...changed })).rejects.toThrow(
        'different delivery request',
      );
    }
    expect(server.requests).toEqual([]);
  });

  it('rejects a non-canonical sender identity before state or app-server effects', async () => {
    const server = await fake({ threadStatus: 'idle' });
    const deliveryInput = input(server);

    await expect(
      deliverReliably({
        ...deliveryInput,
        sender: { ...deliveryInput.sender, threadId: 'different-sender-thread' },
      }),
    ).rejects.toThrow('Sender thread id must match the canonical sender address');

    await expect(stat(statePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(server.requests).toEqual([]);
  });

  it('rejects work that reaches its TTL boundary before dispatch', async () => {
    const server = await fake({ threadStatus: 'idle' });
    const clock = sequenceClock([0, 1_000, 1_000]);

    const result = await deliverReliably({ ...input(server), ttlMs: 1_000, now: clock });

    expect(result).toMatchObject({ status: 'rejected', reason: 'expired' });
    expect(server.requests).toEqual([]);
    expect((await state()).deliveries[0]).toMatchObject({
      senderThreadId: 'thread-sender',
      targetThreadId: 'thread-target',
    });
  });

  it('does not sleep or retry when the next safe delay reaches anchored expiry', async () => {
    const server = await fake({
      threadStatus: 'idle',
      scriptedResponses: { 'turn/start': [{ errorCode: -32_001 }, 'success'] },
    });
    const sleeps: number[] = [];

    const result = await deliverReliably({
      ...input(server),
      ttlMs: 1_000,
      now: sequenceClock([0, 100, 100, 100]),
      retryPolicy: { retryCount: 1, initialDelayMs: 900, backoff: 1, jitter: 0 },
      jitterSample: () => 0.5,
      sleep: async (delay) => {
        sleeps.push(delay);
      },
    });

    expect(result).toMatchObject({
      status: 'rejected',
      reason: 'expired',
      sentAt: '1970-01-01T00:00:00.000Z',
      expiresAt: '1970-01-01T00:00:01.000Z',
    });
    expect(sleeps).toEqual([]);
    expect(turnRequests(server)).toHaveLength(1);
  });

  it('keeps an ambiguous dropped acknowledgment unknown until explicitly retried', async () => {
    const server = await fake({
      threadStatus: 'idle',
      scriptedResponses: { 'turn/start': ['drop', 'success'] },
    });
    const first = await deliverReliably(input(server));
    const afterFirst = turnRequests(server).length;

    const duplicate = await deliverReliably(input(server));
    const retried = await deliverReliably({ ...input(server), retryUnknown: true });

    expect(first).toMatchObject({ status: 'unknown', reason: 'ambiguous', attempt: 1 });
    expect(duplicate).toEqual(first);
    expect(turnRequests(server)).toHaveLength(afterFirst + 1);
    expect(retried).toMatchObject({ status: 'delivered', attempt: 2 });
    expect(retried.sentAt).toBe(first.sentAt);
    expect(retried.expiresAt).toBe(first.expiresAt);
    expect((await state()).deliveries[0]).toMatchObject({
      senderThreadId: 'thread-sender',
      targetThreadId: 'thread-target',
    });
  });

  it('retries a lost pre-turn response without duplicating model-visible input', async () => {
    const server = await fake({
      threadStatus: 'idle',
      scriptedResponses: { 'thread/read': ['drop', 'success'] },
    });

    const result = await deliverReliably({
      ...input(server),
      retryPolicy: { retryCount: 1, initialDelayMs: 0, backoff: 1, jitter: 0 },
      sleep: async () => undefined,
    });

    expect(result.status).toBe('delivered');
    expect(server.requests.filter((request) => request.method === 'thread/read')).toHaveLength(2);
    expect(turnRequests(server)).toHaveLength(1);
  });

  it('bounds retries when the target socket cannot be opened before dispatch', async () => {
    const server = await fake({ threadStatus: 'idle' });
    let connectionAttempts = 0;

    const result = await deliverReliably({
      ...input(server),
      retryPolicy: { retryCount: 1, initialDelayMs: 0, backoff: 1, jitter: 0 },
      sleep: async () => undefined,
      dispatch: async () => {
        connectionAttempts += 1;
        const client = new AppServerClient({ socketPath: join(root, 'missing.sock') });
        await client.connect();
        throw new Error('Unreachable after a failed connection');
      },
    });

    expect(result).toMatchObject({ status: 'rejected', reason: 'pre-dispatch' });
    expect(connectionAttempts).toBe(2);
    expect(server.requests).toEqual([]);
  });

  it('keeps an explicit pre-turn app-server refusal terminal', async () => {
    const server = await fake({
      threadStatus: 'idle',
      scriptedResponses: { 'thread/read': [{ errorCode: -32_600 }] },
    });

    const result = await deliverReliably({
      ...input(server),
      retryPolicy: { retryCount: 2, initialDelayMs: 0, backoff: 1, jitter: 0 },
      sleep: async () => undefined,
    });

    expect(result).toMatchObject({ status: 'rejected', reason: 'refused' });
    expect(server.requests.filter((request) => request.method === 'thread/read')).toHaveLength(1);
    expect(turnRequests(server)).toEqual([]);
  });

  it('retries a lost resume acknowledgment before sending one not-loaded turn', async () => {
    const server = await fake({
      threadStatus: 'notLoaded',
      scriptedResponses: { 'thread/resume': ['drop', 'success'] },
    });

    const result = await deliverReliably({
      ...input(server),
      retryPolicy: { retryCount: 1, initialDelayMs: 0, backoff: 1, jitter: 0 },
      sleep: async () => undefined,
    });

    expect(result.status).toBe('delivered');
    expect(server.requests.filter((request) => request.method === 'thread/resume')).toHaveLength(2);
    expect(turnRequests(server)).toHaveLength(1);
    expect(envelopesFromTurnRequests(server)[0]).toMatchObject({
      messageId,
      sentAt: result.sentAt,
      expiresAt: result.expiresAt,
    });
  });

  it('bounds retries for an invalid successful thread/read response before any turn', async () => {
    const server = await fake({ threadStatus: 'idle', invalidResultMethod: 'thread/read' });

    const result = await deliverReliably({
      ...input(server),
      retryPolicy: { retryCount: 1, initialDelayMs: 0, backoff: 1, jitter: 0 },
      sleep: async () => undefined,
    });

    expect(result).toMatchObject({ status: 'rejected', reason: 'pre-dispatch' });
    expect(server.requests.filter((request) => request.method === 'thread/read')).toHaveLength(2);
    expect(turnRequests(server)).toEqual([]);
  });

  it('keeps a turn with an invalid acknowledgment unknown and does not retry it', async () => {
    const server = await fake({ threadStatus: 'idle', invalidResultMethod: 'turn/start' });

    const result = await deliverReliably({
      ...input(server),
      retryPolicy: { retryCount: 2, initialDelayMs: 0, backoff: 1, jitter: 0 },
      sleep: async () => undefined,
    });

    expect(result).toMatchObject({ status: 'unknown', reason: 'ambiguous' });
    expect(turnRequests(server)).toHaveLength(1);
  });

  it('keeps an active steer with an invalid acknowledgment unknown and preserves its turn id', async () => {
    const server = await fake({ threadStatus: 'active', invalidResultMethod: 'turn/steer' });

    const result = await deliverReliably({
      ...input(server),
      retryPolicy: { retryCount: 2, initialDelayMs: 0, backoff: 1, jitter: 0 },
      sleep: async () => undefined,
    });

    expect(result).toMatchObject({ status: 'unknown', reason: 'ambiguous' });
    const [steer] = turnRequests(server);
    expect(turnRequests(server)).toHaveLength(1);
    expect(steer?.method).toBe('turn/steer');
    expect(steer?.params).toMatchObject({ expectedTurnId: 'turn-active' });
  });

  it('keeps a non-overload turn response refusal terminal without retry', async () => {
    const server = await fake({
      threadStatus: 'idle',
      scriptedResponses: { 'turn/start': [{ errorCode: -32_600 }] },
    });

    const result = await deliverReliably({
      ...input(server),
      retryPolicy: { retryCount: 2, initialDelayMs: 0, backoff: 1, jitter: 0 },
      sleep: async () => undefined,
    });

    expect(result).toMatchObject({ status: 'rejected', reason: 'refused' });
    expect(turnRequests(server)).toHaveLength(1);
  });

  it('closes a failed initialize connection before a reliable retry completes', async () => {
    let activeConnections = 0;
    const server = await fake({
      threadStatus: 'idle',
      scriptedResponses: { initialize: [{ errorCode: -32_001 }, 'success'] },
      onConnectionChange: (change) => {
        activeConnections += change;
      },
    });

    const result = await deliverReliably({
      ...input(server),
      retryPolicy: { retryCount: 1, initialDelayMs: 0, backoff: 1, jitter: 0 },
      sleep: async () => undefined,
    });

    expect(result.status).toBe('delivered');
    expect(server.requests.filter((request) => request.method === 'initialize')).toHaveLength(2);
    expect(activeConnections).toBe(0);
  });

  it('does not settle a reservation with an acknowledgment for another target thread', async () => {
    const server = await fake({ threadStatus: 'idle' });

    await expect(
      deliverReliably({
        ...input(server),
        dispatch: async () => ({
          acceptedBy: 'turn/start',
          targetThreadId: 'different-target-thread',
          turnId: 'turn-wrong-target',
        }),
      }),
    ).rejects.toThrow('acknowledgment target does not match');
    expect((await state()).deliveries[0]).toMatchObject({
      status: 'prepared',
      targetThreadId: 'thread-target',
    });
    expect(server.requests).toEqual([]);
  });

  it('allows one concurrent owner and returns its settled receipt to the contender', async () => {
    const server = await fake({ threadStatus: 'idle', responseDelayMs: 40 });

    const [first, second] = await Promise.all([
      deliverReliably(input(server)),
      deliverReliably(input(server)),
    ]);

    expect(first).toEqual(second);
    expect(first.status).toBe('delivered');
    expect(turnRequests(server)).toHaveLength(1);
    expect((await state()).deliveries).toHaveLength(1);
  });

  it('returns conservative unknown when a contender bound expires without taking ownership', async () => {
    const server = await fake({ threadStatus: 'idle' });
    const accepted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const owner = deliverReliably({
      ...input(server),
      dispatch: async (envelope) => {
        const result = await dispatch(server, envelope);
        accepted.resolve();
        await release.promise;
        return result;
      },
    });
    try {
      await Promise.race([
        accepted.promise,
        owner.then(() => {
          throw new Error('Owner finished before the fake server accepted the turn');
        }),
      ]);
      const contender = await deliverReliably({
        ...input(server),
        contenderWaitMs: 10,
        contenderPollMs: 2,
      });
      expect(contender).toMatchObject({ status: 'unknown', reason: 'contended' });
      expect((await state()).deliveries[0]).toMatchObject({
        status: 'prepared',
        senderThreadId: 'thread-sender',
        targetThreadId: 'thread-target',
      });
    } finally {
      release.resolve();
      await owner;
    }
    expect((await owner).status).toBe('delivered');
    expect(turnRequests(server)).toHaveLength(1);
  });

  it('transitions an abandoned reservation to unknown and requires explicit retry authority', async () => {
    const server = await fake({ threadStatus: 'idle' });
    const request = normalizeDeliveryRequest(input(server));
    const store = new LocalStateStore(statePath);
    await store.reserveDelivery({
      messageId,
      requestDigest: deliveryRequestDigest(request),
      senderEndpointId: request.sender.address.endpointId,
      senderThreadId: request.sender.address.threadId,
      targetEndpointId: request.target.endpointId,
      targetThreadId: request.target.threadId,
      ttlMs: request.ttlMs,
      now: 0,
      leaseMs: 10,
      retryUnknown: false,
    });

    const abandoned = await deliverReliably({ ...input(server), now: () => 11 });
    expect(abandoned).toMatchObject({ status: 'unknown', attempt: 1 });
    expect(server.requests).toEqual([]);

    const retried = await deliverReliably({
      ...input(server),
      now: () => 12,
      retryUnknown: true,
    });
    expect(retried).toMatchObject({ status: 'delivered', attempt: 2 });
  });

  it('migrates v1 endpoint state to v2 without changing endpoints or permissions', async () => {
    const socketPath = join(root, 'registered.sock');
    const endpoint = {
      endpointId: endpointIdForCanonicalPath(socketPath),
      socketPath,
      addedAt: '2026-08-15T00:00:00.000Z',
    };
    await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
    await writeFile(statePath, `${JSON.stringify({ schemaVersion: 1, endpoints: [endpoint] })}\n`, {
      mode: 0o600,
    });
    const server = await fake({ threadStatus: 'idle' });

    await deliverReliably(input(server));

    const migrated = await state();
    expect(migrated.schemaVersion).toBe(2);
    expect(migrated.endpoints).toEqual([endpoint]);
    expect(migrated.deliveries).toHaveLength(1);
    expect((await stat(statePath)).mode & 0o777).toBe(0o600);
  });

  it('preserves delivery dedupe state when referenced endpoint removal is rejected', async () => {
    const server = await fake({ threadStatus: 'idle' });
    const store = new LocalStateStore(statePath);
    const endpoint = await createEndpointCandidate(server.socketPath, 'registered');
    await store.addEndpoint({ ...endpoint, addedAt: '2026-08-15T00:00:00.000Z' });
    const deliveryInput = {
      ...input(server),
      store,
      target: { ...input(server).target, endpointId: endpoint.endpointId },
    };
    const delivered = await deliverReliably(deliveryInput);
    const beforeRemoval = await readFile(statePath);
    const turnCount = turnRequests(server).length;

    await expect(store.removeEndpoint(endpoint.endpointId)).rejects.toThrow(
      'referenced by a delivery receipt',
    );

    expect(await readFile(statePath)).toEqual(beforeRemoval);
    await expect(deliverReliably(deliveryInput)).resolves.toEqual(delivered);
    expect(turnRequests(server)).toHaveLength(turnCount);
  });

  it('resolves the sender endpoint independently and rejects duplicate source threads', async () => {
    const first = await fake({ threadStatus: 'idle', threadListPages: [['thread-sender']] });
    const second = await fake({ threadStatus: 'idle', threadListPages: [['thread-sender']] });
    const store = new LocalStateStore(statePath);
    const firstCandidate = await createEndpointCandidate(first.socketPath, 'registered');
    const secondCandidate = await createEndpointCandidate(second.socketPath, 'registered');
    await store.addEndpoint({ ...firstCandidate, addedAt: '2026-08-15T00:00:00.000Z' });
    await store.addEndpoint({ ...secondCandidate, addedAt: '2026-08-15T00:00:00.000Z' });
    const environment = environmentFor(first.socketPath);

    await expect(
      resolveSource({
        sourceThreadId: 'thread-sender',
        allowEndpointInference: true,
        environment,
        store,
      }),
    ).rejects.toThrow('exactly one');

    await expect(
      resolveSource({
        sourceThreadId: 'thread-sender',
        allowEndpointInference: false,
        environment,
        store,
      }),
    ).rejects.toThrow('requires --from-endpoint');

    await expect(
      resolveSource({
        sourceThreadId: 'thread-sender',
        sourceEndpointId: firstCandidate.endpointId,
        allowEndpointInference: false,
        environment,
        store,
      }),
    ).resolves.toEqual({
      scheme: 'codex-thread',
      endpointId: firstCandidate.endpointId,
      threadId: 'thread-sender',
    });
    expect(turnRequests(first)).toEqual([]);
    expect(turnRequests(second)).toEqual([]);
  });
});

function input(server: FakeAppServer): ReliableDeliveryOptions {
  const targetEndpointId = endpointIdForCanonicalPath(server.socketPath);
  return {
    store: new LocalStateStore(statePath),
    messageId,
    sender: {
      kind: 'codex-agent',
      threadId: 'thread-sender',
      address: {
        scheme: 'codex-thread',
        endpointId: 'ep_1234567890123456789012',
        threadId: 'thread-sender',
      },
      project: { name: 'source-project' },
    },
    target: {
      scheme: 'codex-thread',
      endpointId: targetEndpointId,
      threadId: 'thread-target',
    },
    text: 'test-only delivery message',
    ttlMs: 1_000,
    correlationId: 'correlation-1',
    retryPolicy: { retryCount: 0, initialDelayMs: 0, backoff: 1, jitter: 0 },
    classifyDispatchError: classifyAppServerDispatchError,
    dispatch: (envelope) => dispatch(server, envelope),
  };
}

async function dispatch(server: FakeAppServer, envelope: IntercomEnvelopeV2) {
  const client = new AppServerClient({ socketPath: server.socketPath, requestTimeoutMs: 200 });
  await client.connect();
  try {
    return await dispatchSerializedMessage(
      client,
      envelope.target.threadId,
      serializeEnvelopeV2(envelope),
    );
  } finally {
    await client.close();
  }
}

async function fake(options: Parameters<typeof startFakeAppServer>[0]): Promise<FakeAppServer> {
  const server = await startFakeAppServer(options);
  servers.push(server);
  return server;
}

function turnRequests(server: FakeAppServer) {
  return server.requests.filter((request) => request.method.startsWith('turn/'));
}

function envelopesFromTurnRequests(server: FakeAppServer) {
  return turnRequests(server).map((request) => {
    const params = request.params as { readonly input?: readonly { readonly text?: string }[] };
    const serialized = params.input?.[0]?.text;
    if (serialized === undefined) {
      throw new Error('Turn request did not contain an envelope');
    }
    return intercomEnvelopeV2Schema.parse(
      JSON.parse(serialized.slice(serialized.indexOf('\n') + 1)),
    );
  });
}

function sequenceClock(values: readonly number[]): () => number {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)] ?? 0;
}

function environmentFor(socketPath: string): EnvironmentConfig {
  return {
    codexHome: root,
    defaultSocketPath: socketPath,
    socketPath,
    socketSource: 'default',
    statePath,
    defaultProjectName: 'test',
    requestTimeoutMs: 200,
    discoveryTimeoutMs: 200,
    discoveryConcurrency: 2,
  };
}

async function state(): Promise<{
  schemaVersion: number;
  endpoints: unknown[];
  deliveries: Array<{ status: string }>;
}> {
  return JSON.parse(await readFile(statePath, 'utf8')) as {
    schemaVersion: number;
    endpoints: unknown[];
    deliveries: Array<{ status: string }>;
  };
}
