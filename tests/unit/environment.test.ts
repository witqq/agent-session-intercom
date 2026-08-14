import { describe, expect, it } from 'vitest';
import { loadEnvironment } from '../../src/config/environment.js';

describe('agent environment', () => {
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
});
