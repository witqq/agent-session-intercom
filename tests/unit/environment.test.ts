import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadEnvironment } from '../../src/config/environment.js';

describe('agent environment', () => {
  it('shares only Intercom state across the selected homes and protects a separate ledger', () => {
    const root = mkdtempSync(join(tmpdir(), 'intercom-pair-'));
    const first = join(root, 'first');
    const second = join(root, 'second');
    const other = join(root, 'other');
    const pair = { AGENT_SESSION_INTERCOM_PROFILES: `${first}:${second}` };
    const config = (home: string) => loadEnvironment({ ...pair, CODEX_HOME: home });
    try {
      const original = loadEnvironment({ CODEX_HOME: first });
      const independent = loadEnvironment({ CODEX_HOME: second });
      expect(config(second).statePath).toBe(original.statePath);
      expect(config(first).statePath).toBe(original.statePath);
      expect(config(second).defaultSocketPath).toBe(independent.defaultSocketPath);
      expect(config(other)).toEqual(loadEnvironment({ CODEX_HOME: other }));
      mkdirSync(join(second, 'agent-session-intercom'), { recursive: true });
      writeFileSync(independent.statePath, 'existing');
      expect(() => config(first)).toThrow(/separate Intercom state/);
      expect(() => config(second)).toThrow(/separate Intercom state/);
      expect(loadEnvironment({ CODEX_HOME: second })).toEqual(independent);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['', 'one:two', '/one:/one/', '/one:/two:/three'])(
    'rejects invalid profile pair %s',
    (pair) => {
      expect(() => loadEnvironment({ AGENT_SESSION_INTERCOM_PROFILES: pair })).toThrow(
        'AGENT_SESSION_INTERCOM_PROFILES',
      );
    },
  );

  it('derives the current sender address from CODEX_THREAD_ID', () => {
    expect(
      loadEnvironment(
        {
          CODEX_HOME: '/codex-home',
          CODEX_THREAD_ID: ' thread-from-environment ',
        },
        '/workspace/source-project',
      ),
    ).toMatchObject({
      senderThreadId: 'thread-from-environment',
      defaultProjectName: 'source-project',
    });
  });

  it('does not fabricate a sender address outside a Codex session', () => {
    expect(
      loadEnvironment({ CODEX_HOME: '/codex-home' }, '/workspace/source-project'),
    ).not.toHaveProperty('senderThreadId');
  });

  it.each(['20ms', '0', '-1', '1.5', 'Infinity'])('rejects malformed timeout %s', (timeout) => {
    expect(() =>
      loadEnvironment({
        CODEX_HOME: '/codex-home',
        AGENT_SESSION_INTERCOM_TIMEOUT_MS: timeout,
      }),
    ).toThrow('AGENT_SESSION_INTERCOM_TIMEOUT_MS must be a positive safe integer');
  });

  it('rejects a blank explicit socket path and Codex home', () => {
    expect(() => loadEnvironment({ CODEX_APP_SERVER_SOCKET: ' ' })).toThrow(
      'CODEX_APP_SERVER_SOCKET must not be blank',
    );
    expect(() => loadEnvironment({ CODEX_HOME: ' ' })).toThrow('CODEX_HOME must not be blank');
  });

  it('uses a non-empty project label for the filesystem root', () => {
    expect(loadEnvironment({ CODEX_HOME: '/codex-home' }, '/').defaultProjectName).toBe('root');
  });

  it('derives private state and default endpoint paths from the isolated Codex home', () => {
    expect(loadEnvironment({ CODEX_HOME: '/isolated-codex-home' })).toMatchObject({
      defaultSocketPath: '/isolated-codex-home/app-server-control/app-server-control.sock',
      socketPath: '/isolated-codex-home/app-server-control/app-server-control.sock',
      socketSource: 'default',
      statePath: '/isolated-codex-home/agent-session-intercom/state.json',
      discoveryTimeoutMs: 2_000,
      discoveryConcurrency: 4,
    });
  });

  it('marks an environment endpoint as ephemeral configuration', () => {
    expect(
      loadEnvironment({
        CODEX_HOME: '/isolated-codex-home',
        CODEX_APP_SERVER_SOCKET: '/test-owned/app-server.sock',
      }),
    ).toMatchObject({
      defaultSocketPath: '/isolated-codex-home/app-server-control/app-server-control.sock',
      environmentSocketPath: '/test-owned/app-server.sock',
      socketPath: '/test-owned/app-server.sock',
      socketSource: 'environment',
    });
  });

  it('validates the optional canonical source endpoint independently from the target socket', () => {
    const sourceEndpointId = 'ep_1234567890123456789012';
    expect(
      loadEnvironment({
        CODEX_HOME: '/isolated-codex-home',
        CODEX_APP_SERVER_SOCKET: '/test-owned/target.sock',
        AGENT_SESSION_INTERCOM_SOURCE_ENDPOINT: sourceEndpointId,
      }),
    ).toMatchObject({
      socketPath: '/test-owned/target.sock',
      sourceEndpointId,
    });
    expect(() =>
      loadEnvironment({
        CODEX_HOME: '/isolated-codex-home',
        AGENT_SESSION_INTERCOM_SOURCE_ENDPOINT: 'invalid',
      }),
    ).toThrow('Source endpoint id is invalid');
  });

  it.each([
    ['AGENT_SESSION_INTERCOM_DISCOVERY_TIMEOUT_MS', '0'],
    ['AGENT_SESSION_INTERCOM_DISCOVERY_TIMEOUT_MS', '1.5'],
    ['AGENT_SESSION_INTERCOM_DISCOVERY_CONCURRENCY', '0'],
    ['AGENT_SESSION_INTERCOM_DISCOVERY_CONCURRENCY', '17'],
  ])('rejects invalid discovery setting %s=%s', (name, value) => {
    expect(() => loadEnvironment({ CODEX_HOME: '/isolated-codex-home', [name]: value })).toThrow();
  });
});
