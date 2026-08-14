import { describe, expect, it } from 'vitest';
import { AppServerClient, listThreads } from '../../src/index.js';
import { loadEnvironment } from '../../src/config/environment.js';

const liveEnabled = process.env.AGENT_SESSION_INTERCOM_LIVE === '1';

describe.skipIf(!liveEnabled)('live existing Codex app-server smoke', () => {
  it('lists at least one session without starting a server', async () => {
    const environment = loadEnvironment();
    const client = new AppServerClient({
      socketPath: environment.socketPath,
      requestTimeoutMs: environment.requestTimeoutMs,
    });
    await client.connect();
    try {
      const threads = await listThreads(client, { limit: 1 });
      expect(threads.length).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });
});
