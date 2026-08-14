import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { endpointIdForCanonicalPath, MAX_REGISTERED_ENDPOINTS } from '../../src/index.js';
import { startFakeAppServer, type FakeAppServer } from '../helpers/fake-app-server.js';

const execFileAsync = promisify(execFile);
const cliPath = new URL('../../dist/cli.js', import.meta.url);

let testCodexHome: string;
let servers: FakeAppServer[] = [];

beforeEach(async () => {
  testCodexHome = await mkdtemp(join(tmpdir(), 'agent-session-intercom-cli-home-'));
});

afterEach(async () => {
  await Promise.all(servers.map((server) => server.close()));
  servers = [];
  await rm(testCodexHome, { recursive: true, force: true });
});

describe('CLI machine contract', () => {
  it.each(['--json', '--ndjson'])(
    'emits a versioned redacted session result for %s',
    async (mode) => {
      const server = await createFakeServer({ threadStatus: 'idle' });

      const { stdout, stderr } = await runCli(['sessions', '--socket', server.socketPath, mode]);

      expect(stderr).toBe('');
      expect(stdout.trim().split('\n')).toHaveLength(1);
      const result = JSON.parse(stdout) as {
        type: string;
        version: number;
        sessions: Array<Record<string, unknown>>;
      };
      expect(result.type).toBe('session-list');
      expect(result.version).toBe(1);
      expect(result.sessions[0]).toMatchObject({
        threadId: 'thread-target-1',
        project: 'target-project',
        status: 'idle',
      });
      expect(stdout).not.toContain('/workspace/target-project');
      expect(stdout).not.toContain('turns');
    },
  );

  it('discovers sessions from two registered fake endpoints across CLI processes', async () => {
    const first = await createFakeServer({
      threadStatus: 'idle',
      threadId: 'thread-first',
      threadName: 'First agent',
      threadCwd: '/test-workspaces/first-project',
    });
    const second = await createFakeServer({
      threadStatus: 'active',
      threadId: 'thread-second',
      threadName: 'Second agent',
      threadCwd: '/test-workspaces/second-project',
    });

    await runCli(['endpoints', 'add', first.socketPath, '--label', 'first', '--json']);
    await runCli(['endpoints', 'add', second.socketPath, '--label', 'second', '--json']);
    const { stdout, stderr } = await runCli(['sessions', '--json']);

    expect(stderr).toBe('');
    const result = JSON.parse(stdout) as {
      endpoints: Array<{ endpointId: string; status: string; label?: string }>;
      sessions: Array<{
        endpointId: string;
        address: string;
        threadId: string;
        project: string;
      }>;
    };
    expect(result.endpoints.filter((endpoint) => endpoint.status === 'reachable')).toHaveLength(2);
    expect(result.endpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'unreachable' }),
        expect.objectContaining({ label: 'first', status: 'reachable' }),
        expect.objectContaining({ label: 'second', status: 'reachable' }),
      ]),
    );
    expect(result.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ threadId: 'thread-first-2', project: 'first-project' }),
        expect.objectContaining({ threadId: 'thread-second-2', project: 'second-project' }),
      ]),
    );
    for (const session of result.sessions) {
      expect(session.address).toBe(`${session.endpointId}:${session.threadId}`);
    }
    expect(stdout).not.toContain(first.socketPath);
    expect(stdout).not.toContain(second.socketPath);
    const persistedState = JSON.parse(
      await readFile(join(testCodexHome, 'agent-session-intercom', 'state.json'), 'utf8'),
    ) as { endpoints: Array<{ socketPath: string }> };
    expect(new Set(persistedState.endpoints.map((endpoint) => endpoint.socketPath))).toEqual(
      new Set([await realpath(first.socketPath), await realpath(second.socketPath)]),
    );
    expectOnlyDiscoveryRequests();
  });

  it('reports mixed healthy and unreachable endpoints in human output', async () => {
    const server = await createFakeServer({ threadStatus: 'idle' });
    await runCli(['endpoints', 'add', server.socketPath, '--json']);
    server.requests.length = 0;

    const { stdout, stderr } = await runCli(['sessions']);

    expect(stderr).toBe('');
    expect(stdout).toMatch(/Endpoint ep_\S+\tdefault\tunreachable/);
    expect(stdout).toMatch(/ep_\S+:thread-target-2\tidle\ttarget-project\tTarget agent/);
    expect(stdout).not.toContain(server.socketPath);
    expectOnlyDiscoveryRequests();
  });

  it('reports an all-unreachable discovery in human output instead of an empty success', async () => {
    const { stdout, stderr } = await runCli(['sessions']);

    expect(stderr).toBe('');
    expect(stdout).toMatch(/^Endpoint ep_\S+\tdefault\tunreachable\n$/);
    expect(stdout).not.toContain('No sessions found.');
  });

  it('auto-registers a successfully used explicit endpoint for later discovery', async () => {
    const server = await createFakeServer({ threadStatus: 'idle' });

    await runCli(['sessions', '--socket', server.socketPath, '--json']);
    const { stdout } = await runCli(['endpoints', 'list', '--json']);

    const result = JSON.parse(stdout) as {
      endpoints: Array<{ endpointId: string; status: string }>;
    };
    expect(result.endpoints).toEqual([
      expect.objectContaining({ endpointId: expect.stringMatching(/^ep_/), status: 'reachable' }),
    ]);
    expect(stdout).not.toContain(server.socketPath);
    expectOnlyDiscoveryRequests();
  });

  it('does not persist a failed explicit endpoint', async () => {
    const missingSocketPath = join(tmpdir(), `agent-session-intercom-missing-${randomUUID()}.sock`);

    await expect(
      runCli(['sessions', '--socket', missingSocketPath, '--json']),
    ).rejects.toBeInstanceOf(Error);
    const { stdout } = await runCli(['endpoints', 'list', '--json']);

    expect(JSON.parse(stdout)).toMatchObject({ endpoints: [] });
    expect(stdout).not.toContain(missingSocketPath);
  });

  it('bounds discovery when a connected fake endpoint stops responding', async () => {
    const server = await createFakeServer({ threadStatus: 'idle', responseDelayMs: 100 });
    const environment = isolatedEnvironment({
      AGENT_SESSION_INTERCOM_DISCOVERY_TIMEOUT_MS: '10',
    });

    let observed: unknown;
    try {
      await runCli(['sessions', '--socket', server.socketPath, '--json'], environment);
    } catch (error) {
      observed = error;
    }

    const failure = observed as Error & { code?: number; stderr?: string };
    expect(failure.code).toBe(1);
    expect(JSON.parse(failure.stderr ?? '')).toEqual({
      type: 'error',
      version: 1,
      message: 'initialize timed out after 10ms',
    });
    expect(failure.stderr).not.toContain(server.socketPath);
    expect(server.requests.map((request) => request.method)).toEqual(['initialize']);
  });

  it('keeps an environment-only endpoint ephemeral unless explicitly added', async () => {
    const server = await createFakeServer({ threadStatus: 'idle' });
    const configuredEnvironment = isolatedEnvironment({
      CODEX_APP_SERVER_SOCKET: server.socketPath,
    });

    const { stdout: sessionsOutput } = await runCli(['sessions', '--json'], configuredEnvironment);
    const { stdout: endpointsOutput } = await runCli(['endpoints', 'list', '--json']);

    const sessionResult = JSON.parse(sessionsOutput) as {
      endpoints: Array<{ source: string; status: string }>;
    };
    expect(sessionResult.endpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'default', status: 'unreachable' }),
        expect.objectContaining({ source: 'environment', status: 'reachable' }),
      ]),
    );
    expect(JSON.parse(endpointsOutput)).toMatchObject({ endpoints: [] });
    expectOnlyDiscoveryRequests();
  });

  it('removes one registered endpoint by its redacted stable id', async () => {
    const server = await createFakeServer({ threadStatus: 'idle' });
    const { stdout: addOutput } = await runCli([
      'endpoints',
      'add',
      server.socketPath,
      '--label',
      'local',
      '--json',
    ]);
    const endpointId = (JSON.parse(addOutput) as { endpointId: string }).endpointId;

    const { stdout: removeOutput } = await runCli(['endpoints', 'remove', endpointId, '--json']);
    const { stdout: listOutput } = await runCli(['endpoints', 'list', '--json']);

    expect(JSON.parse(removeOutput)).toEqual({
      type: 'endpoint-removed',
      version: 1,
      endpointId,
    });
    expect(JSON.parse(listOutput)).toMatchObject({ endpoints: [] });
    expect(removeOutput).not.toContain(server.socketPath);
    expectOnlyDiscoveryRequests();
  });

  it('keeps explicit list and send usable when automatic registration is full', async () => {
    const statePath = join(testCodexHome, 'agent-session-intercom', 'state.json');
    const endpoints = Array.from({ length: MAX_REGISTERED_ENDPOINTS }, (_, index) => {
      const socketPath = join(testCodexHome, 'full-registry', `endpoint-${index}.sock`);
      return {
        endpointId: endpointIdForCanonicalPath(socketPath),
        socketPath,
        addedAt: '2026-08-15T12:00:00.000Z',
      };
    });
    await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
    await writeFile(statePath, `${JSON.stringify({ schemaVersion: 1, endpoints })}\n`, {
      mode: 0o600,
    });
    const server = await createFakeServer({ threadStatus: 'idle' });

    const { stdout: sessionsOutput } = await runCli([
      'sessions',
      '--socket',
      server.socketPath,
      '--json',
    ]);
    const { stdout: sendOutput } = await runCli([
      'send',
      'thread-target',
      'test-only message',
      '--from-thread',
      'thread-sender',
      '--socket',
      server.socketPath,
      '--json',
    ]);

    expect(JSON.parse(sessionsOutput)).toMatchObject({
      endpoints: [{ status: 'reachable', registration: 'registry-full' }],
      sessions: [expect.objectContaining({ threadId: 'thread-target-1' })],
    });
    expect(JSON.parse(sendOutput)).toMatchObject({
      type: 'message-accepted',
      endpointRegistration: 'registry-full',
      acceptedBy: 'turn/start',
    });
    const persisted = JSON.parse(await readFile(statePath, 'utf8')) as {
      endpoints: Array<{ socketPath: string }>;
    };
    expect(persisted.endpoints).toHaveLength(MAX_REGISTERED_ENDPOINTS);
    expect(persisted.endpoints.some((endpoint) => endpoint.socketPath === server.socketPath)).toBe(
      false,
    );
    expect(server.requests.some((request) => request.method === 'thread/list')).toBe(true);
    expect(server.requests.some((request) => request.method === 'turn/start')).toBe(true);
  });

  it('emits deterministic structured errors and a nonzero exit status', async () => {
    let observed: unknown;
    try {
      await runCli(['sessions', '--limit', '0', '--json']);
    } catch (error) {
      observed = error;
    }

    expect(observed).toBeInstanceOf(Error);
    const failure = observed as Error & { code?: number; stdout?: string; stderr?: string };
    expect(failure.code).toBe(1);
    expect(failure.stdout).toBe('');
    expect(JSON.parse(failure.stderr ?? '')).toEqual({
      type: 'error',
      version: 1,
      message: '--limit must be an integer between 1 and 500',
    });
  });

  it('redacts an absolute Unix socket path from connection errors', async () => {
    const missingSocketPath = join(tmpdir(), `agent-session-intercom-missing-${randomUUID()}.sock`);
    let observed: unknown;
    try {
      await runCli(['sessions', '--socket', missingSocketPath, '--json']);
    } catch (error) {
      observed = error;
    }

    const failure = observed as Error & { code?: number; stdout?: string; stderr?: string };
    expect(failure.code).toBe(1);
    expect(failure.stdout).toBe('');
    const structuredError = JSON.parse(failure.stderr ?? '') as { message: string };
    expect(structuredError.message).toMatch(/^Cannot connect to Codex app-server Unix socket/);
    expect(structuredError.message).not.toContain(missingSocketPath);
  });

  it('redacts an absolute socket path from canonicalization errors', async () => {
    const oversizedSocketPath = `/${'a'.repeat(300)}`;
    let observed: unknown;
    try {
      await runCli(['sessions', '--socket', oversizedSocketPath, '--json']);
    } catch (error) {
      observed = error;
    }

    const failure = observed as Error & { code?: number; stderr?: string };
    expect(failure.code).toBe(1);
    const structuredError = JSON.parse(failure.stderr ?? '') as { message: string };
    expect(structuredError.message).toMatch(/^ENAMETOOLONG:/);
    expect(structuredError.message).toContain('<redacted-path>');
    expect(structuredError.message).not.toContain(oversizedSocketPath);
  });

  it('redacts the private state path from filesystem errors', async () => {
    const blockedCodexHome = join(testCodexHome, 'not-a-directory');
    await writeFile(blockedCodexHome, 'test-only');
    let observed: unknown;
    try {
      await runCli(
        ['endpoints', 'list', '--json'],
        isolatedEnvironment({ CODEX_HOME: blockedCodexHome }),
      );
    } catch (error) {
      observed = error;
    }

    const failure = observed as Error & { code?: number; stderr?: string };
    expect(failure.code).toBe(1);
    const structuredError = JSON.parse(failure.stderr ?? '') as { message: string };
    expect(structuredError.message).toMatch(/^ENOTDIR:/);
    expect(structuredError.message).toContain('<redacted-path>');
    expect(structuredError.message).not.toContain(blockedCodexHome);
    expect(structuredError.message).not.toContain(testCodexHome);
  });

  it.each(['1.5', 'Infinity', '501'])(
    'rejects invalid CLI limit %s before connecting',
    async (limit) => {
      let observed: unknown;
      try {
        await runCli(['sessions', '--limit', limit, '--json']);
      } catch (error) {
        observed = error;
      }

      const failure = observed as Error & { code?: number; stdout?: string; stderr?: string };
      expect(failure.code).toBe(1);
      expect(failure.stdout).toBe('');
      expect(JSON.parse(failure.stderr ?? '')).toEqual({
        type: 'error',
        version: 1,
        message: '--limit must be an integer between 1 and 500',
      });
    },
  );

  it.each([
    {
      name: 'a missing positional argument',
      arguments: ['send', 'thread-target', '--json'],
      message: "missing required argument 'message'",
    },
    {
      name: 'an unknown option',
      arguments: ['sessions', '--json', '--bogus'],
      message: "unknown option '--bogus'",
    },
    {
      name: 'mutually exclusive output modes',
      arguments: ['sessions', '--json', '--ndjson'],
      message: '--json and --ndjson are mutually exclusive',
    },
  ])('emits a structured machine error for $name', async ({ arguments: arguments_, message }) => {
    let observed: unknown;
    try {
      await runCli(arguments_);
    } catch (error) {
      observed = error;
    }

    const failure = observed as Error & { code?: number; stdout?: string; stderr?: string };
    expect(failure.code).toBe(1);
    expect(failure.stdout).toBe('');
    expect(JSON.parse(failure.stderr ?? '')).toEqual({ type: 'error', version: 1, message });
  });

  it('fails before connecting when neither Codex nor the caller supplies a sender thread id', async () => {
    const environment = isolatedEnvironment();
    delete environment.CODEX_THREAD_ID;

    let observed: unknown;
    try {
      await runCli(['send', 'thread-target', 'message', '--json'], environment);
    } catch (error) {
      observed = error;
    }

    const failure = observed as Error & { code?: number; stdout?: string; stderr?: string };
    expect(failure.code).toBe(1);
    expect(JSON.parse(failure.stderr ?? '')).toEqual({
      type: 'error',
      version: 1,
      message:
        'Sender thread id is unavailable; pass --from-thread or run inside Codex with CODEX_THREAD_ID',
    });
  });

  it('rejects a blank target address before connecting', async () => {
    let observed: unknown;
    try {
      await runCli(['send', '   ', 'message', '--json']);
    } catch (error) {
      observed = error;
    }

    const failure = observed as Error & { code?: number; stdout?: string; stderr?: string };
    expect(failure.code).toBe(1);
    expect(failure.stdout).toBe('');
    expect(JSON.parse(failure.stderr ?? '')).toEqual({
      type: 'error',
      version: 1,
      message: 'Target thread id must not be blank',
    });
  });

  it('rejects an unqualified thread id present on two endpoints before delivery', async () => {
    const first = await createFakeServer({ threadStatus: 'idle', threadId: 'thread-shared' });
    const second = await createFakeServer({ threadStatus: 'idle', threadId: 'thread-shared' });
    await runCli(['endpoints', 'add', first.socketPath, '--json']);
    await runCli(['endpoints', 'add', second.socketPath, '--json']);
    first.requests.length = 0;
    second.requests.length = 0;

    let observed: unknown;
    try {
      await runCli([
        'send',
        'thread-shared-2',
        'test-only message',
        '--from-thread',
        'thread-sender',
        '--json',
      ]);
    } catch (error) {
      observed = error;
    }

    const failure = observed as Error & { code?: number; stderr?: string };
    expect(failure.code).toBe(1);
    expect(JSON.parse(failure.stderr ?? '')).toEqual({
      type: 'error',
      version: 1,
      message:
        'Target thread id is ambiguous across app-server endpoints; pass --socket or use an endpoint-aware address',
    });
    for (const fakeServer of [first, second]) {
      expect(fakeServer.requests.map((request) => request.method)).toEqual([
        'initialize',
        'initialized',
        'thread/list',
      ]);
      expect(fakeServer.requests.some((request) => request.method === 'thread/read')).toBe(false);
      expect(fakeServer.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
    }
  });

  it('finds an ambiguous duplicate beyond the first 500 endpoint sessions', async () => {
    const targetThreadId = 'thread-deep-duplicate';
    const first = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: [[targetThreadId]],
    });
    const hiddenPages = Array.from({ length: 5 }, (_, page) =>
      Array.from({ length: 100 }, (_, index) => `thread-filler-${page}-${index}`),
    );
    const second = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: [...hiddenPages, [targetThreadId]],
    });
    await runCli(['endpoints', 'add', first.socketPath, '--json']);
    await runCli(['endpoints', 'add', second.socketPath, '--json']);
    first.requests.length = 0;
    second.requests.length = 0;

    let observed: unknown;
    try {
      await runCli([
        'send',
        targetThreadId,
        'test-only message',
        '--from-thread',
        'thread-sender',
        '--json',
      ]);
    } catch (error) {
      observed = error;
    }

    const failure = observed as Error & { code?: number; stderr?: string };
    expect(failure.code).toBe(1);
    expect(JSON.parse(failure.stderr ?? '')).toMatchObject({
      message:
        'Target thread id is ambiguous across app-server endpoints; pass --socket or use an endpoint-aware address',
    });
    expect(second.requests.filter((request) => request.method === 'thread/list')).toHaveLength(6);
    for (const fakeServer of [first, second]) {
      expect(fakeServer.requests.some((request) => request.method === 'thread/read')).toBe(false);
      expect(fakeServer.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
    }
  });

  it('rejects a bare target when bounded membership scanning cannot prove absence', async () => {
    const pages = Array.from({ length: 101 }, (_, index) => [`thread-page-${index}`]);
    const server = await createFakeServer({ threadStatus: 'idle', threadListPages: pages });
    await runCli(['endpoints', 'add', server.socketPath, '--json']);
    server.requests.length = 0;

    let observed: unknown;
    try {
      await runCli([
        'send',
        'thread-not-in-bounded-scan',
        'test-only message',
        '--from-thread',
        'thread-sender',
        '--json',
      ]);
    } catch (error) {
      observed = error;
    }

    const failure = observed as Error & { code?: number; stderr?: string };
    expect(failure.code).toBe(1);
    expect(JSON.parse(failure.stderr ?? '')).toMatchObject({
      message:
        'Cannot establish target thread uniqueness across reachable app-server endpoints; use an endpoint-aware address or pass --socket',
    });
    expect(server.requests.filter((request) => request.method === 'thread/list')).toHaveLength(100);
    expect(server.requests.some((request) => request.method === 'thread/read')).toBe(false);
    expect(server.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
  });

  it('delivers an endpoint-aware address through its registered fake endpoint', async () => {
    const server = await createFakeServer({ threadStatus: 'idle' });
    const { stdout: addOutput } = await runCli(['endpoints', 'add', server.socketPath, '--json']);
    const endpointId = (JSON.parse(addOutput) as { endpointId: string }).endpointId;
    server.requests.length = 0;

    const { stdout, stderr } = await runCli([
      'send',
      `${endpointId}:thread-target`,
      'test-only message',
      '--from-thread',
      'thread-sender',
      '--json',
    ]);

    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toMatchObject({
      type: 'message-accepted',
      targetThreadId: 'thread-target',
      acceptedBy: 'turn/start',
    });
    expect(server.requests.map((request) => request.method)).toEqual([
      'initialize',
      'initialized',
      'thread/read',
      'turn/start',
    ]);
  });

  it('resolves one unqualified thread id across registered fake endpoints', async () => {
    const server = await createFakeServer({ threadStatus: 'idle', threadId: 'thread-unique' });
    await runCli(['endpoints', 'add', server.socketPath, '--json']);
    server.requests.length = 0;

    const { stdout } = await runCli([
      'send',
      'thread-unique-2',
      'test-only message',
      '--from-thread',
      'thread-sender',
      '--json',
    ]);

    expect(JSON.parse(stdout)).toMatchObject({
      type: 'message-accepted',
      targetThreadId: 'thread-unique-2',
      acceptedBy: 'turn/start',
    });
    expect(server.requests.filter((request) => request.method === 'thread/list')).toHaveLength(1);
    expect(server.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  });

  it('emits a redacted delivery acknowledgment with sender and reply context', async () => {
    const server = await createFakeServer({ threadStatus: 'active' });

    const { stdout, stderr } = await runCli([
      'send',
      'thread-target',
      'private test message',
      '--from-thread',
      'thread-sender',
      '--from-project',
      'source-project',
      '--socket',
      server.socketPath,
      '--json',
    ]);

    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toMatchObject({
      type: 'message-accepted',
      version: 1,
      targetThreadId: 'thread-target',
      acceptedBy: 'turn/steer',
      replyTo: { scheme: 'codex-thread', threadId: 'thread-sender' },
      sender: { threadId: 'thread-sender', project: { name: 'source-project' } },
    });
    expect(stdout).not.toContain('private test message');
    expect(stdout).not.toContain(server.socketPath);
  });

  it('derives the sender and reply address from CODEX_THREAD_ID', async () => {
    const server = await createFakeServer({ threadStatus: 'idle' });
    const environment = isolatedEnvironment({ CODEX_THREAD_ID: 'thread-from-environment' });

    const { stdout, stderr } = await runCli(
      ['send', 'thread-target', 'isolated test message', '--socket', server.socketPath, '--json'],
      environment,
    );

    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toMatchObject({
      replyTo: { threadId: 'thread-from-environment' },
      sender: { threadId: 'thread-from-environment' },
    });
  });
});

function isolatedEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  delete environment.NO_COLOR;
  delete environment.FORCE_COLOR;
  delete environment.CODEX_APP_SERVER_SOCKET;
  delete environment.CODEX_THREAD_ID;
  delete environment.AGENT_SESSION_INTERCOM_SOURCE_ENDPOINT;
  delete environment.AGENT_SESSION_INTERCOM_STATE_PATH;
  delete environment.AGENT_SESSION_INTERCOM_TIMEOUT_MS;
  delete environment.AGENT_SESSION_INTERCOM_DISCOVERY_TIMEOUT_MS;
  delete environment.AGENT_SESSION_INTERCOM_DISCOVERY_CONCURRENCY;
  return { ...environment, CODEX_HOME: testCodexHome, ...overrides };
}

async function createFakeServer(
  options: Parameters<typeof startFakeAppServer>[0],
): Promise<FakeAppServer> {
  const server = await startFakeAppServer(options);
  servers.push(server);
  return server;
}

function expectOnlyDiscoveryRequests(): void {
  const allowedMethods = new Set(['initialize', 'initialized', 'thread/list']);
  for (const server of servers) {
    expect(server.requests.length).toBeGreaterThan(0);
    expect(server.requests.every((request) => allowedMethods.has(request.method))).toBe(true);
  }
}

function runCli(arguments_: string[], environment: NodeJS.ProcessEnv = isolatedEnvironment()) {
  return execFileAsync(process.execPath, [cliPath.pathname, ...arguments_], {
    env: environment,
  });
}
