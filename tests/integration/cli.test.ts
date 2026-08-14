import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { startFakeAppServer, type FakeAppServer } from '../helpers/fake-app-server.js';

const execFileAsync = promisify(execFile);
const cliPath = new URL('../../dist/cli.js', import.meta.url);
const childEnvironment = { ...process.env };
delete childEnvironment.NO_COLOR;
delete childEnvironment.FORCE_COLOR;

let server: FakeAppServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe('CLI machine contract', () => {
  it.each(['--json', '--ndjson'])(
    'emits a versioned redacted session result for %s',
    async (mode) => {
      server = await startFakeAppServer({ threadStatus: 'idle' });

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
    const environment = { ...childEnvironment };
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

  it('emits a redacted delivery acknowledgment with sender and reply context', async () => {
    server = await startFakeAppServer({ threadStatus: 'active' });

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
    server = await startFakeAppServer({ threadStatus: 'idle' });
    const environment = { ...childEnvironment, CODEX_THREAD_ID: 'thread-from-environment' };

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

function runCli(arguments_: string[], environment: NodeJS.ProcessEnv = childEnvironment) {
  return execFileAsync(process.execPath, [cliPath.pathname, ...arguments_], {
    env: environment,
  });
}
