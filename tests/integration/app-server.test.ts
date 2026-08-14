import { afterEach, describe, expect, it } from 'vitest';
import {
  AppServerClient,
  intercomEnvelopeSchema,
  listThreads,
  readThread,
  sendMessage,
} from '../../src/index.js';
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

    await expect(listThreads(client)).rejects.toThrow('Codex app-server transport error');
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
