import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EnvironmentConfig } from '../../src/config/environment.js';
import {
  collectEndpointCandidates,
  discoverSessions,
  MAX_DISCOVERY_ENDPOINTS,
} from '../../src/core/discover-sessions.js';
import { createEndpointCandidate } from '../../src/domain/endpoints.js';
import { LocalStateStore } from '../../src/state/local-state.js';

const isolatedRoot = '/tmp/agent-session-intercom-unit-isolated';
const environment: EnvironmentConfig = {
  codexHome: join(isolatedRoot, 'codex-home'),
  defaultSocketPath: join(isolatedRoot, 'codex-home', 'default.sock'),
  socketPath: join(isolatedRoot, 'codex-home', 'default.sock'),
  socketSource: 'default',
  statePath: join(isolatedRoot, 'codex-home', 'state.json'),
  defaultProjectName: 'unit-test',
  requestTimeoutMs: 20_000,
  discoveryTimeoutMs: 2_000,
  discoveryConcurrency: 4,
};

describe('bounded endpoint discovery policy', () => {
  it('de-duplicates identical canonical explicit candidates', async () => {
    const socketPath = join(isolatedRoot, 'same.sock');
    const candidates = await collectEndpointCandidates({
      environment,
      store: new LocalStateStore(environment.statePath),
      explicitSocketPaths: [socketPath, socketPath],
      explicitOnly: true,
    });

    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ source: 'explicit', socketPath });
  });

  it('rejects an unbounded candidate input set before probing', async () => {
    const explicitSocketPaths = Array.from({ length: MAX_DISCOVERY_ENDPOINTS + 1 }, (_, index) =>
      join(isolatedRoot, `candidate-${index}.sock`),
    );

    await expect(
      collectEndpointCandidates({
        environment,
        store: new LocalStateStore(environment.statePath),
        explicitSocketPaths,
        explicitOnly: true,
      }),
    ).rejects.toThrow(`Endpoint discovery is limited to ${MAX_DISCOVERY_ENDPOINTS} candidates`);
  });

  it('validates limits and concurrency even when no endpoint can be contacted', async () => {
    await expect(discoverSessions({ candidates: [], limit: 0 })).rejects.toThrow(
      'Session discovery limit must be an integer between 1 and 500',
    );
    await expect(discoverSessions({ candidates: [], concurrency: 17 })).rejects.toThrow(
      'Discovery concurrency must not exceed 16',
    );
    await expect(discoverSessions({ candidates: [], requestTimeoutMs: 0 })).rejects.toThrow(
      'Discovery request timeout must be a positive safe integer',
    );
    await expect(discoverSessions({ candidates: [], discoveryTimeoutMs: 0 })).rejects.toThrow(
      'Discovery timeout must be a positive safe integer',
    );
    await expect(
      discoverSessions({
        candidates: [],
        limitMode: 'invalid' as NonNullable<Parameters<typeof discoverSessions>[0]['limitMode']>,
      }),
    ).rejects.toThrow('Discovery limit mode is invalid');
    await expect(
      discoverSessions({ candidates: [], registerSuccessfulExplicit: true }),
    ).rejects.toThrow('Successful explicit registration requires a local state store');
  });

  it('rejects too many direct public candidates before probing', async () => {
    const candidate = await createEndpointCandidate(
      join(isolatedRoot, 'missing-direct.sock'),
      'explicit',
    );

    await expect(
      discoverSessions({
        candidates: Array.from({ length: MAX_DISCOVERY_ENDPOINTS + 1 }, () => candidate),
      }),
    ).rejects.toThrow(`Endpoint discovery is limited to ${MAX_DISCOVERY_ENDPOINTS} candidates`);
  });
});
