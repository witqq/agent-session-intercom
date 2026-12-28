import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, onTestFinished } from 'vitest';
import { endpointIdForCanonicalPath, intercomEnvelopeV2Schema } from '../../src/index.js';
import { type FakeAppServerOptions, startFakeAppServer } from '../helpers/fake-app-server.js';

const execFileAsync = promisify(execFile);
const cliPath = new URL('../../dist/cli.js', import.meta.url).pathname;

async function profiles(second: Partial<FakeAppServerOptions> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'intercom-profiles-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const firstHome = join(root, 'first');
  const secondHome = join(root, 'second');

  async function profile(home: string, threadId: string, options: FakeAppServerOptions) {
    const server = await startFakeAppServer({
      threadId,
      threadListPages: [[threadId, `${threadId}-other`], ['shared']],
      ...options,
    });
    onTestFinished(() => server.close());
    const control = join(home, 'app-server-control');
    await mkdir(control, { recursive: true });
    await symlink(server.socketPath, join(control, 'app-server-control.sock'));
    const endpointId = endpointIdForCanonicalPath(await realpath(server.socketPath));
    return {
      env: {
        HOME: root,
        CODEX_HOME: home,
        CODEX_THREAD_ID: threadId,
        AGENT_SESSION_INTERCOM_PROFILES: `${firstHome}:${secondHome}`,
      },
      state: join(home, 'agent-session-intercom', 'state.json'),
      socketPath: server.socketPath,
      address: `${endpointId}:${threadId}`,
      identity: { endpointId, threadId },
      requests: server.requests,
      mutations: () =>
        server.requests.filter(
          ({ method }) => method.startsWith('turn/') || method === 'thread/resume',
        ),
    };
  }

  const a = await profile(firstHome, 'alice', { threadStatus: 'idle' });
  const b = await profile(secondHome, 'bob', { threadStatus: 'active', ...second });
  return { a, b };
}

async function cli(env: NodeJS.ProcessEnv, args: string[], expectedCode = 0): Promise<unknown> {
  const result = await execFileAsync(process.execPath, [cliPath, ...args, '--json'], { env }).then(
    (output) => ({ ...output, code: 0 }),
    (failure: { code: number; stdout: string; stderr: string }) => failure,
  );
  expect(result.code, result.stderr || result.stdout).toBe(expectedCode);
  return JSON.parse(result.stdout || result.stderr);
}

function envelope(params: unknown) {
  const { input } = params as { input: [{ text: string }] };
  expect(input).toHaveLength(1);
  const [header, body] = input[0].text.split('\n');
  expect(header).toBe('[agent-session-intercom/v2]');
  if (!body) throw new Error('Missing envelope body');
  return intercomEnvelopeV2Schema.parse(JSON.parse(body));
}

it.each([
  ['who', 'agents'],
  ['sessions', 'sessions'],
])(
  '%s shows both addresses in either home even when one server fills the limit',
  async (command, key) => {
    const { a, b } = await profiles();
    for (const { env } of [a, b]) {
      const result = await cli(env, [command, '--limit', '2']);
      const rows = (result as Record<string, { address: string }[]>)[key] ?? [];
      expect(rows.map((row) => row.address).sort()).toEqual([a.address, b.address].sort());
    }
    for (const { requests } of [a, b]) {
      for (const { method, params } of requests) {
        expect(['initialize', 'initialized', 'thread/list', 'thread/loaded/list']).toContain(
          method,
        );
        if (method === 'thread/list') expect(params).toMatchObject({ useStateDbOnly: true });
      }
    }
  },
);

it('includes a loaded-only sender in discovery, routing and reply without reading its history', async () => {
  const { a, b } = await profiles({
    threadListPages: [[]],
    loadedIds: ['bob'],
    parentThreadId: 'parent',
  });
  expect(await cli(a.env, ['who'])).toMatchObject({
    endpoints: [{ profile: 'current' }, { profile: 'peer' }],
    agents: expect.arrayContaining([
      expect.objectContaining({ address: b.address, parentThreadId: 'parent' }),
      expect.objectContaining({ address: a.address, parentThreadId: null }),
    ]),
  });
  expect(await cli(b.env, ['find', 'bob'])).toMatchObject({
    kind: 'one',
    matches: [{ address: b.address, parentThreadId: 'parent' }],
  });
  expect(await cli(a.env, ['sessions', '--socket', b.socketPath])).toMatchObject({
    sessions: [{ address: b.address }],
  });
  const id = 'aa000000-1111-4111-8111-111111111111';
  await cli(a.env, ['send', 'bob', 'question', '--message-id', id]);
  await cli(b.env, ['reply', id.toUpperCase(), 'answer']);
  await cli(a.env, ['contacts', 'add', 'remote', 'bob', '--socket', b.socketPath]);
  expect(b.mutations()).toMatchObject([{ method: 'turn/steer' }]);
  expect(a.mutations()).toMatchObject([{ method: 'turn/start' }]);
  for (const request of b.requests.filter((r) => r.method === 'thread/read')) {
    expect(request.params).toMatchObject({ includeTurns: false });
  }
});

it('includes a registered server in complete search and rejects its loaded-only duplicates', async () => {
  const { a, b } = await profiles();
  const extra = await startFakeAppServer({
    threadStatus: 'idle',
    threadId: 'bob-other',
    threadListPages: [[]],
    loadedIds: ['bob-other'],
  });
  onTestFinished(() => extra.close());
  await cli(a.env, ['endpoints', 'add', extra.socketPath]);
  expect(await cli(a.env, ['find', 'bob-other'], 1)).toMatchObject({ kind: 'many' });
  expect(await cli(a.env, ['send', 'bob-other', 'test'], 1)).toMatchObject({
    message: expect.stringContaining('ambiguous'),
  });
  expect(
    await cli({ ...b.env, CODEX_THREAD_ID: 'bob-other' }, ['send', a.address, 'test'], 1),
  ).toMatchObject({
    message: expect.stringContaining('CODEX_THREAD_ID'),
  });
  expect([...a.mutations(), ...b.mutations()]).toEqual([]);
  expect(extra.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
});

it('does not infer uniqueness when an extra server cannot list loaded sessions', async () => {
  const { a, b } = await profiles();
  const extra = await startFakeAppServer({
    threadStatus: 'idle',
    threadListPages: [[]],
    invalidResultMethod: 'thread/loaded/list',
  });
  onTestFinished(() => extra.close());
  const env = { ...a.env, CODEX_APP_SERVER_SOCKET: extra.socketPath };
  expect(await cli(env, ['find', 'bob-other'], 1)).toMatchObject({
    message: expect.stringContaining('complete agent metadata search'),
  });
  expect(await cli(env, ['send', b.address, 'test'], 1)).toMatchObject({
    message: expect.stringContaining('unique source'),
  });
  expect([...a.mutations(), ...b.mutations()]).toEqual([]);
});

it('rejects bare routing when only a loaded session duplicates the target', async () => {
  const { a, b } = await profiles({ loadedIds: ['alice-other'], threadId: 'alice-other' });
  expect(await cli(a.env, ['send', 'alice-other', 'test'], 1)).toMatchObject({
    message: expect.stringContaining('ambiguous'),
  });
  expect([...a.mutations(), ...b.mutations()]).toEqual([]);
});

it('steers the latest active turn and lets only its recipient reply to the idle sender', async () => {
  const { a, b } = await profiles();
  const messageId = randomUUID();
  const replyId = randomUUID();
  const send = ['send', b.address, 'private question', '--message-id', messageId];
  const receipt = await cli(a.env, send);
  expect(receipt).toMatchObject({ messageId, status: 'delivered', acceptedBy: 'turn/steer' });
  expect(await cli(a.env, ['reply', messageId, 'forged'], 1)).toMatchObject({
    message: expect.stringContaining('not the original delivery target'),
  });
  const reply = ['reply', messageId, 'private answer', '--message-id', replyId];
  expect(await cli(b.env, reply)).toMatchObject({
    status: 'delivered',
    acceptedBy: 'turn/start',
    correlationId: messageId,
  });

  for (const { requests, identity } of [a, b]) {
    expect(requests.filter(({ method }) => method === 'thread/read')).toMatchObject([
      { params: { threadId: identity.threadId, includeTurns: false } },
    ]);
  }
  expect(b.requests.filter(({ method }) => method === 'thread/turns/list')).toMatchObject([
    { params: { threadId: 'bob', limit: 1, sortDirection: 'desc', itemsView: 'summary' } },
  ]);
  expect(b.mutations()).toMatchObject([
    { method: 'turn/steer', params: { threadId: 'bob', expectedTurnId: 'turn-active' } },
  ]);
  expect(envelope(b.mutations()[0]?.params)).toMatchObject({
    messageId,
    replyTo: a.identity,
    target: b.identity,
    content: { text: 'private question' },
  });
  expect(a.mutations()).toMatchObject([{ method: 'turn/start', params: { threadId: 'alice' } }]);
  expect(envelope(a.mutations()[0]?.params)).toMatchObject({
    messageId: replyId,
    correlationId: messageId,
    replyTo: b.identity,
    target: a.identity,
    content: { text: 'private answer' },
  });
  const state = await readFile(a.state, 'utf8');
  expect(JSON.parse(state).deliveries).toMatchObject([{ messageId }, { messageId: replyId }]);
  expect(state).not.toContain('private question');
  expect(state).not.toContain('private answer');
  await expect(readFile(b.state)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects missing or duplicated bare targets and a duplicated sender before dispatch', async () => {
  const { a, b } = await profiles();
  for (const [target, error] of [
    ['shared', 'Target thread id is ambiguous'],
    ['missing', 'Target thread id was not found'],
  ] as const) {
    expect(await cli(a.env, ['send', target, 'test'], 1)).toMatchObject({
      message: expect.stringContaining(error),
    });
  }
  const ambiguous = { ...b.env, CODEX_THREAD_ID: 'shared' };
  expect(await cli(ambiguous, ['send', a.address, 'test'], 1)).toMatchObject({
    message: expect.stringContaining('CODEX_THREAD_ID'),
  });
  for (const { requests, mutations } of [a, b]) {
    expect(requests.some(({ method }) => method === 'thread/read')).toBe(false);
    expect(mutations()).toEqual([]);
  }
});

it('starts the idle peer once for concurrent sends of one UUID from both homes', async () => {
  const { a, b } = await profiles();
  const messageId = randomUUID();
  const args = ['send', 'alice', 'test', '--message-id', messageId];
  const [first, second] = await Promise.all([
    cli(b.env, args),
    cli({ ...a.env, CODEX_THREAD_ID: 'bob' }, args),
  ]);
  expect(first).toMatchObject({ messageId, status: 'delivered', replyTo: b.identity });
  expect(second).toEqual(first);
  expect(a.mutations()).toMatchObject([{ method: 'turn/start', params: { threadId: 'alice' } }]);
  expect(b.mutations()).toEqual([]);
});

it('shares an unknown steer receipt across homes without repeating the input', async () => {
  const { a, b } = await profiles({ scriptedResponses: { 'turn/steer': ['drop'] } });
  const messageId = 'ab000000-1111-4111-8111-111111111111';
  const args = ['send', b.address, 'lost confirmation', '--message-id', messageId];
  const first = await cli(a.env, args, 1);
  expect(first).toMatchObject({ messageId, status: 'unknown', reason: 'ambiguous' });
  const retry = [...args.slice(0, -1), messageId.toUpperCase()];
  expect(await cli({ ...b.env, CODEX_THREAD_ID: 'alice' }, retry, 1)).toEqual(first);
  expect(await cli(b.env, args, 1)).toMatchObject({
    message: expect.stringContaining('different delivery request'),
  });
  expect(b.mutations()).toMatchObject([{ method: 'turn/steer' }]);
  expect(a.mutations()).toEqual([]);
});

it('never redirects an overloaded steer to a different turn', async () => {
  const { a, b } = await profiles({
    scriptedResponses: {
      'turn/steer': [{ errorCode: -32001 }],
      'thread/turns/list': [
        'success',
        { result: { data: [{ id: 'next', status: 'inProgress' }] } },
      ],
    },
  });
  expect(await cli(a.env, ['send', b.address, 'test', '--retry-delay-ms', '1'], 1)).toMatchObject({
    status: 'rejected',
  });
  expect(b.requests.filter(({ method }) => method === 'thread/turns/list')).toHaveLength(2);
  expect(b.mutations()).toMatchObject([
    { method: 'turn/steer', params: { expectedTurnId: 'turn-active' } },
  ]);
});

it('treats an acknowledgment for another turn as unknown', async () => {
  const { a, b } = await profiles({
    scriptedResponses: { 'turn/steer': [{ result: { turnId: 'other' } }] },
  });
  expect(await cli(a.env, ['send', b.address, 'test'], 1)).toMatchObject({ status: 'unknown' });
  expect(b.mutations()).toMatchObject([{ method: 'turn/steer' }]);
});

it('does not resume or start an unloaded session in the paired homes', async () => {
  const { a, b } = await profiles({ threadStatus: 'notLoaded' });
  expect(await cli(a.env, ['send', b.address, 'test'], 1)).toMatchObject({ status: 'rejected' });
  expect(b.mutations()).toEqual([]);
});
