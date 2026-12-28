import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  endpointIdForCanonicalPath,
  intercomEnvelopeV2Schema,
  MAX_REGISTERED_ENDPOINTS,
} from '../../src/index.js';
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
  it('reports the public release version without contacting an app-server', async () => {
    const { stdout, stderr } = await runCli(['--version']);

    expect(stdout).toBe('1.0.0\n');
    expect(stderr).toBe('');
    expect(servers).toEqual([]);
  });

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
      message: 'initialize failed during post-dispatch',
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
    const server = await createDeliveryServer({ threadStatus: 'idle' });
    const sourceEndpointId = endpointIdForCanonicalPath(await realpath(server.socketPath));

    const { stdout: sessionsOutput } = await runCli([
      'sessions',
      '--socket',
      server.socketPath,
      '--json',
    ]);
    const paired = isolatedEnvironment({
      AGENT_SESSION_INTERCOM_PROFILES: `${testCodexHome}:${join(testCodexHome, 'peer')}`,
      CODEX_APP_SERVER_SOCKET: server.socketPath,
    });
    const { stdout: sendOutput } = await runCli(
      [
        'send',
        'thread-target',
        'test-only message',
        '--from-thread',
        'thread-sender',
        '--from-endpoint',
        sourceEndpointId,
        '--socket',
        server.socketPath,
        '--json',
      ],
      paired,
    );

    expect(JSON.parse(sessionsOutput)).toMatchObject({
      endpoints: [{ status: 'reachable', registration: 'registry-full' }],
      sessions: expect.arrayContaining([expect.objectContaining({ threadId: 'thread-target-1' })]),
    });
    expect(JSON.parse(sendOutput)).toMatchObject({
      type: 'message-delivery',
      version: 2,
      status: 'delivered',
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

  it.each([
    ['--retry-count', '6'],
    ['--retry-delay-ms', '10001'],
    ['--retry-backoff', '4.1'],
    ['--retry-jitter', '1.1'],
    ['--ttl-ms', '0'],
    ['--message-id', 'not-a-uuid'],
  ])('rejects invalid reliable send option %s=%s before connecting', async (option, value) => {
    const server = await createDeliveryServer({ threadStatus: 'idle' });

    await expect(
      runCli([
        'send',
        'thread-target',
        'test-only message',
        '--from-thread',
        'thread-sender',
        '--from-endpoint',
        endpointIdForCanonicalPath(await realpath(server.socketPath)),
        '--socket',
        server.socketPath,
        option,
        value,
        '--json',
      ]),
    ).rejects.toBeInstanceOf(Error);
    expect(server.requests).toEqual([]);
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
    const first = await createDeliveryServer({
      threadStatus: 'idle',
      threadListPages: [['thread-shared']],
    });
    const second = await createDeliveryServer({
      threadStatus: 'idle',
      threadListPages: [['thread-shared']],
    });
    const { stdout: firstAddOutput } = await runCli([
      'endpoints',
      'add',
      first.socketPath,
      '--json',
    ]);
    await runCli(['endpoints', 'add', second.socketPath, '--json']);
    const sourceEndpointId = (JSON.parse(firstAddOutput) as { endpointId: string }).endpointId;
    first.requests.length = 0;
    second.requests.length = 0;

    let observed: unknown;
    try {
      await runCli([
        'send',
        'thread-shared',
        'test-only message',
        '--from-thread',
        'thread-sender',
        '--from-endpoint',
        sourceEndpointId,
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
      expect(fakeServer.requests.some((request) => request.method === 'thread/read')).toBe(false);
      expect(fakeServer.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
    }
    expect(first.requests.filter((request) => request.method === 'thread/list')).toHaveLength(2);
    expect(second.requests.filter((request) => request.method === 'thread/list')).toHaveLength(1);
  });

  it('finds an ambiguous duplicate beyond the first 500 endpoint sessions', async () => {
    const targetThreadId = 'thread-deep-duplicate';
    const first = await createDeliveryServer({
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
    const { stdout: firstAddOutput } = await runCli([
      'endpoints',
      'add',
      first.socketPath,
      '--json',
    ]);
    await runCli(['endpoints', 'add', second.socketPath, '--json']);
    const sourceEndpointId = (JSON.parse(firstAddOutput) as { endpointId: string }).endpointId;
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
        '--from-endpoint',
        sourceEndpointId,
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
    const server = await createDeliveryServer({ threadStatus: 'idle', threadListPages: pages });
    const { stdout: addOutput } = await runCli(['endpoints', 'add', server.socketPath, '--json']);
    const sourceEndpointId = (JSON.parse(addOutput) as { endpointId: string }).endpointId;
    server.requests.length = 0;

    let observed: unknown;
    try {
      await runCli([
        'send',
        'thread-not-in-bounded-scan',
        'test-only message',
        '--from-thread',
        'thread-sender',
        '--from-endpoint',
        sourceEndpointId,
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
    expect(server.requests.filter((request) => request.method === 'thread/list')).toHaveLength(101);
    expect(server.requests.some((request) => request.method === 'thread/read')).toBe(false);
    expect(server.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
  });

  it('delivers an endpoint-aware address through its registered fake endpoint', async () => {
    const server = await createDeliveryServer({ threadStatus: 'idle' });
    const { stdout: addOutput } = await runCli(['endpoints', 'add', server.socketPath, '--json']);
    const endpointId = (JSON.parse(addOutput) as { endpointId: string }).endpointId;
    server.requests.length = 0;

    const { stdout, stderr } = await runCli([
      'send',
      `${endpointId}:thread-target`,
      'test-only message',
      '--from-thread',
      'thread-sender',
      '--from-endpoint',
      endpointId,
      '--json',
    ]);

    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toMatchObject({
      type: 'message-delivery',
      version: 2,
      status: 'delivered',
      targetThreadId: 'thread-target',
      acceptedBy: 'turn/start',
    });
    expect(server.requests.filter((request) => request.method === 'thread/list')).toHaveLength(1);
    expect(server.requests.filter((request) => request.method === 'thread/read')).toHaveLength(1);
    expect(server.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  });

  it('resolves one unqualified thread id across registered fake endpoints', async () => {
    const server = await createDeliveryServer({ threadStatus: 'idle', threadId: 'thread-unique' });
    const { stdout: addOutput } = await runCli(['endpoints', 'add', server.socketPath, '--json']);
    const sourceEndpointId = (JSON.parse(addOutput) as { endpointId: string }).endpointId;
    server.requests.length = 0;

    const { stdout } = await runCli([
      'send',
      'thread-unique-3',
      'test-only message',
      '--from-thread',
      'thread-sender',
      '--from-endpoint',
      sourceEndpointId,
      '--json',
    ]);

    expect(JSON.parse(stdout)).toMatchObject({
      type: 'message-delivery',
      version: 2,
      status: 'delivered',
      targetThreadId: 'thread-unique-3',
      acceptedBy: 'turn/start',
    });
    expect(server.requests.filter((request) => request.method === 'thread/list')).toHaveLength(2);
    expect(server.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  });

  it.each(['--json', '--ndjson'])(
    'emits a redacted delivery acknowledgment with sender and reply context for %s',
    async (mode) => {
      const server = await createDeliveryServer({ threadStatus: 'active' });
      const sourceEndpointId = endpointIdForCanonicalPath(await realpath(server.socketPath));

      const { stdout, stderr } = await runCli([
        'send',
        'thread-target',
        'private test message',
        '--from-thread',
        'thread-sender',
        '--from-endpoint',
        sourceEndpointId,
        '--from-project',
        'source-project',
        '--socket',
        server.socketPath,
        mode,
      ]);

      expect(stderr).toBe('');
      expect(JSON.parse(stdout)).toMatchObject({
        type: 'message-delivery',
        version: 2,
        status: 'delivered',
        targetThreadId: 'thread-target',
        acceptedBy: 'turn/steer',
        replyTo: {
          scheme: 'codex-thread',
          endpointId: sourceEndpointId,
          threadId: 'thread-sender',
        },
        sender: {
          threadId: 'thread-sender',
          address: { endpointId: sourceEndpointId },
          project: { name: 'source-project' },
        },
      });
      expect(stdout).not.toContain('private test message');
      expect(stdout).not.toContain(server.socketPath);
    },
  );

  it('derives the sender and reply address from CODEX_THREAD_ID', async () => {
    const server = await createFakeServer({
      threadStatus: 'idle',
      additionalThreadIds: ['thread-from-environment'],
    });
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

  it('deduplicates a caller-supplied message id across CLI invocations', async () => {
    const server = await createDeliveryServer({ threadStatus: 'idle' });
    const sourceEndpointId = endpointIdForCanonicalPath(await realpath(server.socketPath));
    const stableMessageId = '22222222-2222-4222-8222-222222222222';
    const arguments_ = [
      'send',
      'thread-target',
      'test-only idempotent message',
      '--from-thread',
      'thread-sender',
      '--from-endpoint',
      sourceEndpointId,
      '--message-id',
      stableMessageId,
      '--socket',
      server.socketPath,
      '--json',
    ];

    const first = JSON.parse((await runCli(arguments_)).stdout) as Record<string, unknown>;
    const firstTurnCount = server.requests.filter(
      (request) => request.method === 'turn/start',
    ).length;
    const duplicate = JSON.parse((await runCli(arguments_)).stdout) as Record<string, unknown>;

    expect(first).toMatchObject({
      status: 'delivered',
      messageId: stableMessageId,
      attempt: 1,
    });
    expect(duplicate).toMatchObject({
      status: first.status,
      messageId: first.messageId,
      sentAt: first.sentAt,
      expiresAt: first.expiresAt,
      attempt: first.attempt,
      acceptedBy: first.acceptedBy,
      turnId: first.turnId,
    });
    expect(server.requests.filter((request) => request.method === 'turn/start')).toHaveLength(
      firstTurnCount,
    );
  });

  it('rejects conflicting caller-supplied message ids before app-server access', async () => {
    const server = await createDeliveryServer({ threadStatus: 'idle' });
    const sourceEndpointId = endpointIdForCanonicalPath(await realpath(server.socketPath));
    const stableMessageId = '44444444-4444-4444-8444-444444444444';
    const arguments_ = [
      'send',
      'thread-target',
      'test-only immutable message',
      '--from-thread',
      'thread-sender',
      '--from-endpoint',
      sourceEndpointId,
      '--message-id',
      stableMessageId,
      '--socket',
      server.socketPath,
      '--json',
    ];
    await runCli(arguments_);
    server.requests.length = 0;

    const changedText = [...arguments_];
    changedText[2] = 'changed immutable message';
    const changedSource = replaceFlag(arguments_, '--from-endpoint', 'ep_abcdefghijklmnopqrstuv');
    const changedTarget = [...arguments_];
    changedTarget[1] = 'ep_abcdefghijklmnopqrstuv:thread-target';
    const conflicts = [
      changedText,
      changedSource,
      changedTarget,
      [...arguments_, '--ttl-ms', '1000'],
      [...arguments_, '--correlation-id', 'changed-correlation'],
    ];

    for (const conflict of conflicts) {
      const failure = await rejectedCli(conflict);
      expect(failure.stdout).toBe('');
      expect(failure.stderr).toContain('different delivery request');
      expect(server.requests).toEqual([]);
    }
  });

  it('returns unknown with nonzero status and retries it only with explicit authority', async () => {
    const server = await createDeliveryServer({
      threadStatus: 'idle',
      scriptedResponses: { 'turn/start': ['drop', 'success'] },
    });
    const sourceEndpointId = endpointIdForCanonicalPath(await realpath(server.socketPath));
    const stableMessageId = '33333333-3333-4333-8333-333333333333';
    const arguments_ = [
      'send',
      'thread-target',
      'test-only ambiguous message',
      '--from-thread',
      'thread-sender',
      '--from-endpoint',
      sourceEndpointId,
      '--message-id',
      stableMessageId,
      '--socket',
      server.socketPath,
      '--json',
    ];

    const first = await rejectedCli(arguments_);
    const firstTurnCount = server.requests.filter(
      (request) => request.method === 'turn/start',
    ).length;
    const duplicate = await rejectedCli(arguments_);
    const retried = JSON.parse((await runCli([...arguments_, '--retry-unknown'])).stdout) as Record<
      string,
      unknown
    >;

    expect(JSON.parse(first.stdout)).toMatchObject({
      status: 'unknown',
      reason: 'ambiguous',
      attempt: 1,
    });
    expect(JSON.parse(duplicate.stdout)).toMatchObject({
      status: 'unknown',
      messageId: stableMessageId,
      sentAt: (JSON.parse(first.stdout) as { sentAt: string }).sentAt,
      expiresAt: (JSON.parse(first.stdout) as { expiresAt: string }).expiresAt,
      attempt: 1,
    });
    expect(first.stderr).toBe('');
    expect(server.requests.filter((request) => request.method === 'turn/start')).toHaveLength(
      firstTurnCount + 1,
    );
    expect(retried).toMatchObject({ status: 'delivered', attempt: 2 });
  });

  it('returns a redacted rejected result with nonzero status before any turn request', async () => {
    const server = await createDeliveryServer({ threadStatus: 'systemError' });
    const sourceEndpointId = endpointIdForCanonicalPath(await realpath(server.socketPath));

    const failure = await rejectedCli([
      'send',
      'thread-target',
      'test-only rejected message',
      '--from-thread',
      'thread-sender',
      '--from-endpoint',
      sourceEndpointId,
      '--socket',
      server.socketPath,
      '--json',
    ]);

    expect(JSON.parse(failure.stdout)).toMatchObject({
      type: 'message-delivery',
      version: 2,
      status: 'rejected',
      reason: 'refused',
    });
    expect(failure.stderr).toBe('');
    expect(server.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
    expect(failure.stdout).not.toContain('test-only rejected message');
    expect(failure.stdout).not.toContain(server.socketPath);
  });

  it('carries the independent source endpoint in a cross-endpoint v2 reply address', async () => {
    const source = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: [['thread-sender']],
    });
    const target = await createFakeServer({ threadStatus: 'idle' });
    const { stdout: sourceAddOutput } = await runCli([
      'endpoints',
      'add',
      source.socketPath,
      '--json',
    ]);
    const { stdout: targetAddOutput } = await runCli([
      'endpoints',
      'add',
      target.socketPath,
      '--json',
    ]);
    const sourceEndpointId = (JSON.parse(sourceAddOutput) as { endpointId: string }).endpointId;
    const targetEndpointId = (JSON.parse(targetAddOutput) as { endpointId: string }).endpointId;
    source.requests.length = 0;
    target.requests.length = 0;

    const { stdout } = await runCli([
      'send',
      `${targetEndpointId}:thread-target`,
      'test-only cross-endpoint message',
      '--from-thread',
      'thread-sender',
      '--from-endpoint',
      sourceEndpointId,
      '--json',
    ]);

    expect(JSON.parse(stdout)).toMatchObject({
      status: 'delivered',
      replyTo: { endpointId: sourceEndpointId, threadId: 'thread-sender' },
      target: { endpointId: targetEndpointId, threadId: 'thread-target' },
    });
    const envelope = envelopeFromTurnRequest(target);
    expect(envelope.replyTo).toEqual({
      scheme: 'codex-thread',
      endpointId: sourceEndpointId,
      threadId: 'thread-sender',
    });
    expect(envelope.target.endpointId).toBe(targetEndpointId);
    expect(source.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
  });
});

describe('CLI address book and reply workflow', () => {
  it('blocks aliases that could redirect a copied address or a bare UUID', async () => {
    const server = await createDeliveryServer({ threadStatus: 'idle' });
    const id = endpointIdForCanonicalPath(await realpath(server.socketPath));
    const address = `${id}:thread-sender`;
    const env = isolatedEnvironment({ CODEX_APP_SERVER_SOCKET: server.socketPath });
    await runCli(['contacts', 'add', 'reviewer', address], env);
    for (const alias of [address, randomUUID()]) {
      const failure = await rejectedCli(['contacts', 'rename', 'reviewer', alias]);
      expect(failure.stderr).toContain('cannot be a session address or UUID');
    }
    expectOnlyDiscoveryRequests();
  });

  it('persists contact add, rename, remove and resolves exact aliases across two endpoints', async () => {
    const first = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: [['thread-first']],
      threadName: 'Shared reviewer',
      threadCwd: '/test-workspaces/shared-project',
    });
    const second = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: [['thread-second']],
      threadName: 'Shared reviewer',
      threadCwd: '/other/shared-project',
    });
    const firstEndpointId = (
      JSON.parse((await runCli(['endpoints', 'add', first.socketPath, '--json'])).stdout) as {
        endpointId: string;
      }
    ).endpointId;
    const secondEndpointId = (
      JSON.parse((await runCli(['endpoints', 'add', second.socketPath, '--json'])).stdout) as {
        endpointId: string;
      }
    ).endpointId;

    const added = JSON.parse(
      (await runCli(['contacts', 'add', 'Reports', `${firstEndpointId}:thread-first`, '--json']))
        .stdout,
    ) as { contact: { alias: string; endpointId: string; threadId: string } };
    expect(added.contact).toEqual({
      alias: 'reports',
      endpointId: firstEndpointId,
      threadId: 'thread-first',
      project: 'shared-project',
      displayLabel: 'Shared reviewer',
      lastSeenAt: '2026-08-06T07:06:40.000Z',
    });
    const humanAdd = await runCli([
      'contacts',
      'add',
      'Second',
      `${secondEndpointId}:thread-second`,
    ]);
    expect(humanAdd.stdout).toBe(`Added second as ${secondEndpointId}:thread-second.\n`);
    expect(humanAdd.stdout).not.toContain(second.socketPath);
    expect(humanAdd.stdout).not.toContain('/other/shared-project');

    const whoOutput = (await runCli(['who', '--json'])).stdout;
    const who = JSON.parse(whoOutput) as {
      agents: Array<{ alias?: string; threadId: string; live: boolean }>;
    };
    expect(who.agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ alias: 'reports', threadId: 'thread-first', live: true }),
        expect.objectContaining({ threadId: 'thread-second', live: true }),
      ]),
    );
    expect(whoOutput).not.toContain(first.socketPath);
    expect(whoOutput).not.toContain(second.socketPath);
    expect(whoOutput).not.toContain('/test-workspaces/shared-project');
    expect(whoOutput).not.toContain('/other/shared-project');
    const humanWho = (await runCli(['who'])).stdout;
    expect(humanWho).toContain('reports\tidle\tshared-project\tShared reviewer');
    expect(humanWho).not.toContain(first.socketPath);
    expect(humanWho).not.toContain('/test-workspaces/shared-project');

    const exactFindOutput = (await runCli(['find', 'REPORTS', '--json'])).stdout;
    expect(JSON.parse(exactFindOutput)).toMatchObject({
      kind: 'one',
      matches: [expect.objectContaining({ alias: 'reports', endpointId: firstEndpointId })],
    });
    expect(exactFindOutput).not.toContain(first.socketPath);
    expect(exactFindOutput).not.toContain('/test-workspaces/shared-project');
    expect((await runCli(['find', 'REPORTS'])).stdout).toBe(
      `reports\t${firstEndpointId}:thread-first\n`,
    );
    const ambiguous = await rejectedCli(['find', 'shared-project', '--json']);
    expect(JSON.parse(ambiguous.stdout)).toMatchObject({ kind: 'many' });
    const humanAmbiguous = await rejectedCli(['find', 'shared-project']);
    expect(humanAmbiguous.stdout).toMatch(/^Ambiguous: /);
    expect(humanAmbiguous.stdout).toContain('reports');
    expect(humanAmbiguous.stdout).toContain('second');
    expect(humanAmbiguous.stdout).not.toContain(first.socketPath);
    expect(humanAmbiguous.stdout).not.toContain('/test-workspaces/shared-project');

    expect((await runCli(['contacts', 'rename', 'reports', 'Primary'])).stdout).toBe(
      'Renamed contact to primary.\n',
    );
    expect(JSON.parse((await runCli(['find', 'PRIMARY', '--json'])).stdout)).toMatchObject({
      kind: 'one',
      matches: [expect.objectContaining({ alias: 'primary' })],
    });
    expect((await runCli(['contacts', 'remove', 'primary'])).stdout).toBe(
      'Removed contact primary.\n',
    );
    expect(JSON.parse((await rejectedCli(['find', 'primary', '--json'])).stdout)).toMatchObject({
      kind: 'none',
    });
    expectOnlyDiscoveryRequests();
  });

  it('keeps a known contact findable after its registered endpoint becomes stale', async () => {
    const server = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: [['thread-stale']],
      threadCwd: '/test-workspaces/private-stale-project',
    });
    const endpointId = (
      JSON.parse((await runCli(['endpoints', 'add', server.socketPath, '--json'])).stdout) as {
        endpointId: string;
      }
    ).endpointId;
    await runCli(['contacts', 'add', 'stale-agent', `${endpointId}:thread-stale`, '--json']);
    server.requests.length = 0;
    await server.close();
    servers = servers.filter((candidate) => candidate !== server);

    const whoOutput = (await runCli(['who', '--json'])).stdout;
    expect(JSON.parse(whoOutput)).toMatchObject({
      endpoints: expect.arrayContaining([
        expect.objectContaining({ endpointId, status: 'unreachable' }),
      ]),
      agents: [
        expect.objectContaining({
          alias: 'stale-agent',
          endpointId,
          threadId: 'thread-stale',
          live: false,
        }),
      ],
    });
    expect(whoOutput).not.toContain(server.socketPath);
    expect(whoOutput).not.toContain('/test-workspaces/private-stale-project');
    expect((await runCli(['who'])).stdout).toContain('stale-agent\tknown');

    const findOutput = (await runCli(['find', 'STALE-AGENT', '--json'])).stdout;
    expect(JSON.parse(findOutput)).toMatchObject({
      kind: 'one',
      matches: [expect.objectContaining({ alias: 'stale-agent', live: false })],
    });
    expect(findOutput).not.toContain(server.socketPath);
    expect(server.requests).toEqual([]);
  });

  it('adds a contact for a live root-cwd session without persisting a blank project', async () => {
    const server = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: [['thread-root']],
      threadCwd: '/',
    });
    const endpointId = (
      JSON.parse((await runCli(['endpoints', 'add', server.socketPath, '--json'])).stdout) as {
        endpointId: string;
      }
    ).endpointId;

    const output = (
      await runCli(['contacts', 'add', 'root-agent', `${endpointId}:thread-root`, '--json'])
    ).stdout;

    expect(JSON.parse(output)).toMatchObject({
      contact: {
        alias: 'root-agent',
        endpointId,
        threadId: 'thread-root',
      },
    });
    expect(JSON.parse(output).contact).not.toHaveProperty('project');
  });

  it('reports metadata ambiguity when another endpoint match follows the global display limit', async () => {
    const sharedThreadId = 'thread-find-beyond-global-limit';
    const firstPages = Array.from({ length: 5 }, (_, page) =>
      Array.from({ length: 100 }, (_, index) =>
        page === 0 && index === 0 ? sharedThreadId : `thread-filler-${page}-${index}`,
      ),
    );
    const first = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: firstPages,
    });
    const second = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: [[sharedThreadId]],
    });
    await runCli(['endpoints', 'add', first.socketPath, '--json']);
    await runCli(['endpoints', 'add', second.socketPath, '--json']);
    first.requests.length = 0;
    second.requests.length = 0;

    const result = await rejectedCli(['find', sharedThreadId, '--json']);

    expect(JSON.parse(result.stdout)).toMatchObject({
      kind: 'many',
      matches: [
        expect.objectContaining({ threadId: sharedThreadId }),
        expect.objectContaining({ threadId: sharedThreadId }),
      ],
    });
    expect(first.requests.filter((request) => request.method === 'thread/list')).toHaveLength(5);
    expect(second.requests.filter((request) => request.method === 'thread/list')).toHaveLength(1);
  });

  it('rejects metadata search when the bounded endpoint scan cannot prove completeness', async () => {
    const pages = Array.from({ length: 101 }, (_, index) => [`thread-page-${index}`]);
    const server = await createFakeServer({ threadStatus: 'idle', threadListPages: pages });
    await runCli(['endpoints', 'add', server.socketPath, '--json']);
    server.requests.length = 0;

    const result = await rejectedCli(['find', 'missing-agent', '--json']);

    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('complete agent metadata search');
    expect(server.requests.filter((request) => request.method === 'thread/list')).toHaveLength(100);
  });

  it('sends to an exact alias while resolving the source endpoint independently', async () => {
    const target = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: [['thread-target']],
    });
    const source = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: [['thread-sender']],
    });
    const targetEndpointId = (
      JSON.parse((await runCli(['endpoints', 'add', target.socketPath, '--json'])).stdout) as {
        endpointId: string;
      }
    ).endpointId;
    const sourceEndpointId = (
      JSON.parse((await runCli(['endpoints', 'add', source.socketPath, '--json'])).stdout) as {
        endpointId: string;
      }
    ).endpointId;
    await runCli(['contacts', 'add', 'reviewer', `${targetEndpointId}:thread-target`, '--json']);
    target.requests.length = 0;
    source.requests.length = 0;
    const messageId = randomUUID();
    const sendArguments = [
      'send',
      'REVIEWER',
      'test-only alias message',
      '--from-thread',
      'thread-sender',
      '--from-endpoint',
      sourceEndpointId,
      '--message-id',
      messageId,
      '--json',
    ];

    const result = JSON.parse((await runCli(sendArguments)).stdout);

    expect(result).toMatchObject({
      status: 'delivered',
      replyTo: { endpointId: sourceEndpointId, threadId: 'thread-sender' },
      target: { endpointId: targetEndpointId, threadId: 'thread-target' },
    });
    expect(envelopeFromTurnRequest(target).target.endpointId).toBe(targetEndpointId);
    expect(source.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
    target.requests.length = 0;

    expect(JSON.parse((await runCli(sendArguments)).stdout)).toMatchObject({
      status: 'delivered',
      messageId,
    });
    expect(target.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
  });

  it('authorizes reply by endpoint plus thread and routes to the original sender', async () => {
    const source = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: [['thread-sender', 'thread-target']],
    });
    const target = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: [['thread-target', 'thread-other']],
    });
    const sourceEndpointId = (
      JSON.parse((await runCli(['endpoints', 'add', source.socketPath, '--json'])).stdout) as {
        endpointId: string;
      }
    ).endpointId;
    const targetEndpointId = (
      JSON.parse((await runCli(['endpoints', 'add', target.socketPath, '--json'])).stdout) as {
        endpointId: string;
      }
    ).endpointId;
    await runCli(['contacts', 'add', 'origin', `${sourceEndpointId}:thread-sender`, '--json']);
    const originalMessageId = randomUUID();
    const originalArguments = [
      'send',
      `${targetEndpointId}:thread-target`,
      'test-only original message',
      '--from-thread',
      'thread-sender',
      '--from-endpoint',
      sourceEndpointId,
      '--message-id',
      originalMessageId,
      '--json',
    ];
    await runCli(originalArguments);
    const statePath = join(testCodexHome, 'agent-session-intercom', 'state.json');
    const beforeRemoval = await readFile(statePath, 'utf8');
    expect(
      (await rejectedCli(['endpoints', 'remove', sourceEndpointId, '--json'])).stderr,
    ).toContain('referenced');
    expect(await readFile(statePath, 'utf8')).toBe(beforeRemoval);
    expect(JSON.parse((await runCli(['find', 'ORIGIN', '--json'])).stdout)).toMatchObject({
      kind: 'one',
      matches: [expect.objectContaining({ endpointId: sourceEndpointId })],
    });
    source.requests.length = 0;
    target.requests.length = 0;

    expect(JSON.parse((await runCli(originalArguments)).stdout)).toMatchObject({
      status: 'delivered',
      messageId: originalMessageId,
    });
    expect(source.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
    expect(target.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
    source.requests.length = 0;
    target.requests.length = 0;

    const wrongEndpoint = await rejectedCli([
      'reply',
      originalMessageId,
      'test-only unauthorized reply',
      '--from-thread',
      'thread-target',
      '--from-endpoint',
      sourceEndpointId,
      '--json',
    ]);
    expect(wrongEndpoint.stderr).toContain('not the original delivery target');
    expect(source.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
    source.requests.length = 0;
    target.requests.length = 0;

    const wrongThread = await rejectedCli([
      'reply',
      originalMessageId,
      'test-only unauthorized thread reply',
      '--from-thread',
      'thread-other',
      '--from-endpoint',
      targetEndpointId,
      '--json',
    ]);
    expect(wrongThread.stderr).toContain('not the original delivery target');
    expect(source.requests).toEqual([]);
    expect(target.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
    source.requests.length = 0;
    target.requests.length = 0;

    const replyMessageId = randomUUID();
    const replyArguments = [
      'reply',
      originalMessageId,
      'test-only authorized reply',
      '--from-thread',
      'thread-target',
      '--from-endpoint',
      targetEndpointId,
      '--message-id',
      replyMessageId,
    ];
    const replyOutput = (await runCli([...replyArguments, '--json'])).stdout;
    const replyResult = JSON.parse(replyOutput);
    expect(replyResult).toMatchObject({
      status: 'delivered',
      correlationId: originalMessageId,
      sender: { address: { endpointId: targetEndpointId, threadId: 'thread-target' } },
      target: { endpointId: sourceEndpointId, threadId: 'thread-sender' },
    });
    const envelope = envelopeFromTurnRequest(source);
    expect(envelope.correlationId).toBe(originalMessageId);
    expect(envelope.content.text).toBe('test-only authorized reply');
    expect(target.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
    expect(replyOutput).not.toContain(source.socketPath);
    expect(replyOutput).not.toContain(target.socketPath);
    expect(replyOutput).not.toContain('test-only original message');
    expect(replyOutput).not.toContain('test-only authorized reply');
    source.requests.length = 0;

    const humanReply = (await runCli(replyArguments)).stdout;
    expect(humanReply).toBe(`Reply ${replyMessageId} delivered after attempt 1.\n`);
    expect(humanReply).not.toContain('test-only original message');
    expect(humanReply).not.toContain('test-only authorized reply');
    expect(humanReply).not.toContain(source.socketPath);
    expect(source.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
  });

  it('rejects a forged stored reply endpoint id before opening the destination', async () => {
    const source = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: [['thread-sender']],
    });
    const target = await createFakeServer({
      threadStatus: 'idle',
      threadListPages: [['thread-target']],
    });
    const sourceEndpointId = (
      JSON.parse((await runCli(['endpoints', 'add', source.socketPath, '--json'])).stdout) as {
        endpointId: string;
      }
    ).endpointId;
    const targetEndpointId = (
      JSON.parse((await runCli(['endpoints', 'add', target.socketPath, '--json'])).stdout) as {
        endpointId: string;
      }
    ).endpointId;
    const originalMessageId = randomUUID();
    await runCli([
      'send',
      `${targetEndpointId}:thread-target`,
      'test-only original message',
      '--from-thread',
      'thread-sender',
      '--from-endpoint',
      sourceEndpointId,
      '--message-id',
      originalMessageId,
      '--json',
    ]);
    const statePath = join(testCodexHome, 'agent-session-intercom', 'state.json');
    const state = JSON.parse(await readFile(statePath, 'utf8')) as {
      deliveries: Array<{ messageId: string; senderEndpointId: string }>;
    };
    const delivery = state.deliveries.find(
      (candidate) => candidate.messageId === originalMessageId,
    );
    if (delivery === undefined) {
      throw new Error('Test delivery record was not created');
    }
    delivery.senderEndpointId = 'ep_zzzzzzzzzzzzzzzzzzzzzz';
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    source.requests.length = 0;
    target.requests.length = 0;

    const failure = await rejectedCli([
      'reply',
      originalMessageId,
      'test-only forged route reply',
      '--from-thread',
      'thread-target',
      '--from-endpoint',
      targetEndpointId,
      '--json',
    ]);

    expect(failure.stderr).toContain('unknown endpoint');
    expect(source.requests).toEqual([]);
    expect(target.requests.some((request) => request.method.startsWith('turn/'))).toBe(false);
  });
});

function isolatedEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  delete environment.NO_COLOR;
  delete environment.FORCE_COLOR;
  delete environment.CODEX_APP_SERVER_SOCKET;
  delete environment.CODEX_THREAD_ID;
  delete environment.AGENT_SESSION_INTERCOM_PROFILES;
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

function createDeliveryServer(
  options: Parameters<typeof startFakeAppServer>[0],
): Promise<FakeAppServer> {
  return createFakeServer({ ...options, additionalThreadIds: ['thread-sender'] });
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

function replaceFlag(arguments_: readonly string[], flag: string, value: string): string[] {
  const result = [...arguments_];
  const index = result.indexOf(flag);
  if (index === -1) {
    return [...result, flag, value];
  }
  result[index + 1] = value;
  return result;
}

async function rejectedCli(arguments_: string[]): Promise<{ stdout: string; stderr: string }> {
  try {
    await runCli(arguments_);
  } catch (error) {
    const failure = error as Error & {
      readonly code?: number;
      readonly stdout?: string;
      readonly stderr?: string;
    };
    expect(failure.code).toBe(1);
    return { stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
  }
  throw new Error('Expected CLI invocation to fail');
}

function envelopeFromTurnRequest(server: FakeAppServer) {
  const request = server.requests.find((candidate) => candidate.method.startsWith('turn/'));
  const params = request?.params as
    { readonly input?: readonly { readonly text?: string }[] } | undefined;
  const serialized = params?.input?.[0]?.text;
  if (serialized === undefined) {
    throw new Error('Fake target did not receive a serialized envelope');
  }
  return intercomEnvelopeV2Schema.parse(JSON.parse(serialized.slice(serialized.indexOf('\n') + 1)));
}
