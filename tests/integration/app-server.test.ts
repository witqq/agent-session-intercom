import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EnvironmentConfig } from '../../src/config/environment.js';
import { inspectThreadMembership, resolveTarget } from '../../src/core/resolve-target.js';
import {
  AppServerClient,
  createEndpointCandidate,
  discoverCompleteSessions,
  discoverSessions,
  intercomEnvelopeSchema,
  listThreads,
  probeEndpoint,
  readThread,
  sendMessage,
} from '../../src/index.js';
import { LocalStateStore } from '../../src/state/local-state.js';
import {
  startFakeAppServer,
  type FakeAppServer,
  type RecordedRequest,
} from '../helpers/fake-app-server.js';

let server: FakeAppServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe('existing Codex app-server transport', () => {
  it('lists sessions over a WebSocket Unix socket without spawning Codex', async () => {
    server = await startFakeAppServer({ threadStatus: 'idle' });
    const client = new AppServerClient({ socketPath: server.socketPath });
    await client.connect();

    const threads = await listThreads(client);

    expect(threads.map((thread) => thread.id)).toEqual(['thread-target-1']);
    expect(server.requests.map((request) => request.method)).toEqual([
      'initialize',
      'initialized',
      'thread/list',
    ]);
    expect(server.requests[0]?.params).toMatchObject({
      clientInfo: {
        name: 'agent_session_intercom',
        title: 'Agent Session Intercom',
        version: '1.0.0',
      },
    });
    await client.close();
  });

  it('sends an explicit client version override in the initialize request', async () => {
    server = await startFakeAppServer({ threadStatus: 'idle' });
    const client = new AppServerClient({
      socketPath: server.socketPath,
      clientVersion: 'test-caller-version',
    });

    await client.connect();

    expect(server.requests[0]?.params).toMatchObject({
      clientInfo: { version: 'test-caller-version' },
    });
    await client.close();
  });

  it('paginates thread discovery up to the requested limit', async () => {
    server = await startFakeAppServer({ threadStatus: 'idle', threadPageCount: 3 });
    const client = new AppServerClient({ socketPath: server.socketPath });
    await client.connect();

    const threads = await listThreads(client, { limit: 2 });

    expect(threads.map((thread) => thread.id)).toEqual(['thread-target-1', 'thread-target-2']);
    expect(server.requests.filter((request) => request.method === 'thread/list')).toHaveLength(2);
    await client.close();
  });

  it('never starts more endpoint probes than the configured concurrency', async () => {
    let releaseInitialize!: () => void;
    const initializeGate = new Promise<void>((resolve) => {
      releaseInitialize = resolve;
    });
    let releaseObservation!: () => void;
    const observationReady = new Promise<void>((resolve) => {
      releaseObservation = resolve;
    });
    let initializeCount = 0;
    let activeConnections = 0;
    let peakConnections = 0;
    const fakeServer = await startFakeAppServer({
      threadStatus: 'idle',
      initializeGate,
      onRequest: (request) => {
        if (request.method === 'initialize') {
          initializeCount += 1;
          if (initializeCount === 2) {
            releaseObservation();
          }
        }
      },
      onConnectionChange: (change) => {
        activeConnections += change;
        peakConnections = Math.max(peakConnections, activeConnections);
      },
    });
    server = fakeServer;
    const candidate = await createEndpointCandidate(fakeServer.socketPath, 'registered');
    const candidates = Array.from({ length: 4 }, () => candidate);

    const discovery = discoverSessions({
      candidates,
      concurrency: 2,
      discoveryTimeoutMs: 1_000,
      requestTimeoutMs: 1_000,
    });
    await observationReady;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(initializeCount).toBe(2);
    expect(peakConnections).toBe(2);
    releaseInitialize();
    const results = await discovery;
    expect(results).toHaveLength(4);
    expect(results.every((result) => result.status === 'reachable')).toBe(true);
    expect(peakConnections).toBe(2);
  });

  it.each(['display', 'complete', 'probe', 'membership'] as const)(
    '%s discovery gives connected thread/list requests their independent request budget',
    async (mode) => {
      let releaseResponse!: () => void;
      const responseGate = new Promise<void>((resolve) => {
        releaseResponse = resolve;
      });
      let observeRequest!: () => void;
      const requestObserved = new Promise<void>((resolve) => {
        observeRequest = resolve;
      });
      server = await startFakeAppServer({
        threadStatus: 'idle',
        threadListPages: [['thread-target']],
        responseGates: { 'thread/list': responseGate },
        onRequest: (request) => {
          if (request.method === 'thread/list') observeRequest();
        },
      });
      const candidate = await createEndpointCandidate(server.socketPath, 'registered');
      const bounds = { requestTimeoutMs: 2_000, discoveryTimeoutMs: 100 };
      const environment: EnvironmentConfig = {
        codexHome: tmpdir(),
        defaultSocketPath: server.socketPath,
        socketPath: server.socketPath,
        socketSource: 'default',
        statePath: join(tmpdir(), 'unused-intercom-state.json'),
        defaultProjectName: 'test',
        discoveryConcurrency: 1,
        ...bounds,
      };
      const operation =
        mode === 'membership'
          ? inspectThreadMembership([candidate], 'thread-target', environment)
          : mode === 'complete'
            ? discoverCompleteSessions({ candidates: [candidate], ...bounds })
            : mode === 'probe'
              ? probeEndpoint(candidate, bounds).then((result) => [result])
              : discoverSessions({ candidates: [candidate], ...bounds });
      try {
        await Promise.race([
          requestObserved,
          operation.then(() => {
            throw new Error('Discovery completed before reaching the thread/list response gate');
          }),
        ]);
        // The server holds a real response until the connection budget has elapsed.
        await new Promise<void>((resolve) => setTimeout(resolve, 120));
        releaseResponse();
        const results = await operation;
        expect(results[0]).toMatchObject({
          status: mode === 'membership' ? 'found' : 'reachable',
          ...(mode === 'complete' ? { complete: true } : {}),
        });
        expect(server.requests.map((request) => request.method)).toEqual([
          'initialize',
          'initialized',
          'thread/list',
        ]);
      } finally {
        releaseResponse();
      }
    },
  );

  it('keeps a stalled initialize handshake within the discovery connection budget', async () => {
    let releaseInitialize!: () => void;
    const initializeGate = new Promise<void>((resolve) => {
      releaseInitialize = resolve;
    });
    let releaseTimer: NodeJS.Timeout | undefined;
    let activeConnections = 0;
    server = await startFakeAppServer({
      threadStatus: 'idle',
      initializeGate,
      onRequest: (request) => {
        if (request.method === 'initialize') {
          releaseTimer = setTimeout(releaseInitialize, 120);
        }
      },
      onConnectionChange: (change) => {
        activeConnections += change;
      },
    });
    const candidate = await createEndpointCandidate(server.socketPath, 'registered');
    try {
      const results = await discoverSessions({
        candidates: [candidate],
        requestTimeoutMs: 2_000,
        discoveryTimeoutMs: 100,
      });
      expect(results[0]).toMatchObject({ status: 'unreachable' });
      expect(server.requests.map((request) => request.method)).toEqual(['initialize']);
      expect(activeConnections).toBe(0);
    } finally {
      clearTimeout(releaseTimer);
      releaseInitialize();
    }
  });

  it.each([0, 17])(
    'rejects public bare-target concurrency %s before connecting',
    async (discoveryConcurrency) => {
      const root = await mkdtemp(join(tmpdir(), 'agent-session-intercom-resolver-'));
      server = await startFakeAppServer({ threadStatus: 'idle' });
      const environment: EnvironmentConfig = {
        codexHome: root,
        defaultSocketPath: server.socketPath,
        socketPath: server.socketPath,
        socketSource: 'default',
        statePath: join(root, 'state.json'),
        defaultProjectName: 'test',
        requestTimeoutMs: 100,
        discoveryTimeoutMs: 100,
        discoveryConcurrency,
      };

      try {
        await expect(
          resolveTarget({
            address: 'thread-must-not-fallback',
            environment,
            store: new LocalStateStore(environment.statePath),
          }),
        ).rejects.toThrow('Discovery concurrency');
        expect(server.requests).toEqual([]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('rejects forged endpoint candidates before opening an app-server connection', async () => {
    server = await startFakeAppServer({ threadStatus: 'idle' });
    const valid = await createEndpointCandidate(server.socketPath, 'registered');
    const forgedCandidates = [
      { ...valid, endpointId: 'forged' },
      { ...valid, source: 'invalid' },
      { ...valid, socketPath: 'relative/app-server.sock' },
    ];

    for (const forged of forgedCandidates) {
      await expect(
        discoverSessions({ candidates: [forged as unknown as typeof valid] }),
      ).rejects.toThrow('Endpoint candidate is invalid');
      await expect(
        probeEndpoint(forged as unknown as typeof valid, {
          requestTimeoutMs: 10,
          discoveryTimeoutMs: 10,
        }),
      ).rejects.toThrow('Endpoint candidate is invalid');
    }
    expect(server.requests).toEqual([]);
  });

  it('rejects invalid public limits before issuing a thread/list request', async () => {
    server = await startFakeAppServer({ threadStatus: 'idle' });
    const client = new AppServerClient({ socketPath: server.socketPath });
    await client.connect();

    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 501]) {
      await expect(listThreads(client, { limit })).rejects.toThrow(
        'Thread list limit must be an integer between 1 and 500',
      );
    }
    expect(server.requests.some((request) => request.method === 'thread/list')).toBe(false);
    await client.close();
  });

  it('rejects invalid addresses and envelopes before issuing thread/read', async () => {
    server = await startFakeAppServer({ threadStatus: 'idle' });
    const client = new AppServerClient({ socketPath: server.socketPath });
    await client.connect();

    for (const threadId of ['', '   ']) {
      await expect(readThread(client, threadId)).rejects.toThrow('Thread id must not be blank');
      await expect(
        sendMessage(client, { ...messageInput(), targetThreadId: threadId }),
      ).rejects.toThrow('Target thread id must not be blank');
    }
    await expect(sendMessage(client, { ...messageInput(), text: '   ' })).rejects.toThrow(
      'Text must not be blank',
    );
    await expect(
      sendMessage(client, {
        ...messageInput(),
        sender: { ...messageInput().sender, threadId: '   ' },
      }),
    ).rejects.toThrow();
    expect(server.requests.some((request) => request.method === 'thread/read')).toBe(false);
    await client.close();
  });

  it('rejects a pending request when the connected WebSocket reports a protocol error', async () => {
    server = await startFakeAppServer({
      threadStatus: 'idle',
      protocolErrorMethod: 'thread/list',
    });
    const client = new AppServerClient({ socketPath: server.socketPath });
    await client.connect();

    await expect(listThreads(client)).rejects.toThrow('thread/list failed during post-dispatch');
    await client.close();
  });

  it('steers the exact active turn and includes sender and reply metadata', async () => {
    server = await startFakeAppServer({ threadStatus: 'active' });
    const client = new AppServerClient({ socketPath: server.socketPath });
    await client.connect();

    const result = await sendMessage(client, messageInput());

    expect(result.acceptedBy).toBe('turn/steer');
    const request = requiredRequest(server.requests, 'turn/steer');
    expect(request.params).toMatchObject({
      threadId: 'thread-target',
      expectedTurnId: 'turn-active',
    });
    expect(extractEnvelope(request).replyTo.threadId).toBe('thread-sender');
    expect(extractEnvelope(request).sender.project.name).toBe('source-project');
    await client.close();
  });

  it('resumes a not-loaded thread before starting a new turn', async () => {
    server = await startFakeAppServer({ threadStatus: 'notLoaded' });
    const client = new AppServerClient({ socketPath: server.socketPath });
    await client.connect();

    const result = await sendMessage(client, messageInput());

    expect(result.acceptedBy).toBe('turn/start');
    expect(server.requests.map((request) => request.method)).toEqual([
      'initialize',
      'initialized',
      'thread/read',
      'thread/resume',
      'turn/start',
    ]);
    await client.close();
  });

  it('rejects a target in systemError without attempting delivery', async () => {
    server = await startFakeAppServer({ threadStatus: 'systemError' });
    const client = new AppServerClient({ socketPath: server.socketPath });
    await client.connect();

    await expect(sendMessage(client, messageInput())).rejects.toThrow('systemError');
    expect(server.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
    await client.close();
  });

  it('rejects an inconsistent active state without an in-progress turn', async () => {
    server = await startFakeAppServer({ threadStatus: 'active', includeActiveTurn: false });
    const client = new AppServerClient({ socketPath: server.socketPath });
    await client.connect();

    await expect(sendMessage(client, messageInput())).rejects.toThrow('no in-progress turn id');
    expect(server.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
    await client.close();
  });
});

function messageInput() {
  return {
    targetThreadId: 'thread-target',
    text: 'Ping from the source agent.',
    sender: {
      kind: 'codex-agent' as const,
      threadId: 'thread-sender',
      project: { name: 'source-project' },
    },
  };
}

function requiredRequest(requests: RecordedRequest[], method: string): RecordedRequest {
  const request = requests.find((candidate) => candidate.method === method);
  if (request === undefined) {
    throw new Error(`Missing request ${method}`);
  }
  return request;
}

function extractEnvelope(request: RecordedRequest) {
  const params = request.params as { input?: Array<{ text?: string }> };
  const text = params.input?.[0]?.text;
  if (text === undefined) {
    throw new Error('Request has no text input');
  }
  const json = text.slice(text.indexOf('\n') + 1);
  return intercomEnvelopeSchema.parse(JSON.parse(json));
}
