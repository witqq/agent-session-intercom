import { basename } from 'node:path';
import { AppServerClient } from '../app-server/client.js';
import type { CodexThread } from '../app-server/schemas.js';
import {
  listThreads,
  type ListThreadsOptions,
  validateThreadListLimit,
} from '../app-server/threads.js';
import { type EnvironmentConfig, validateDiscoveryConcurrency } from '../config/environment.js';
import {
  createEndpointCandidate,
  formatSessionAddress,
  type EndpointCandidate,
  type EndpointSource,
  validateEndpointCandidate,
} from '../domain/endpoints.js';
import { validatePositiveSafeInteger } from '../domain/primitives.js';
import type { LocalStateStore } from '../state/local-state.js';
import {
  registerEndpointIfCapacity,
  type EndpointRegistrationStatus,
} from './register-endpoint.js';

export const MAX_DISCOVERY_ENDPOINTS = 64;

export interface CollectEndpointCandidatesOptions {
  readonly environment: EnvironmentConfig;
  readonly store: LocalStateStore;
  readonly explicitSocketPaths?: readonly string[];
  readonly explicitOnly?: boolean;
}

export interface DiscoverSessionsOptions extends ListThreadsOptions {
  readonly candidates: readonly EndpointCandidate[];
  readonly store?: LocalStateStore;
  readonly registerSuccessfulExplicit?: boolean;
  readonly requestTimeoutMs?: number;
  readonly discoveryTimeoutMs?: number;
  readonly concurrency?: number;
  readonly limitMode?: 'global' | 'per-endpoint';
}

export interface DiscoveredSession {
  readonly endpointId: string;
  readonly address: string;
  readonly thread: CodexThread;
}

export interface EndpointDiscoveryResult {
  readonly endpointId: string;
  readonly source: EndpointSource;
  readonly label?: string;
  readonly status: 'reachable' | 'unreachable';
  readonly sessions: readonly DiscoveredSession[];
  readonly error?: Error;
  readonly registration?: EndpointRegistrationStatus;
}

export async function collectEndpointCandidates(
  options: CollectEndpointCandidatesOptions,
): Promise<EndpointCandidate[]> {
  const inputs: Array<{
    socketPath: string;
    source: EndpointSource;
    label?: string;
  }> = [];
  for (const socketPath of options.explicitSocketPaths ?? []) {
    inputs.push({ socketPath, source: 'explicit' });
  }
  if (options.explicitOnly !== true) {
    inputs.push({
      socketPath: options.environment.defaultSocketPath,
      source: 'default',
    });
    if (options.environment.environmentSocketPath !== undefined) {
      inputs.push({
        socketPath: options.environment.environmentSocketPath,
        source: 'environment',
      });
    }
    for (const endpoint of await options.store.listEndpoints()) {
      inputs.push({
        socketPath: endpoint.socketPath,
        source: 'registered',
        ...(endpoint.label === undefined ? {} : { label: endpoint.label }),
      });
    }
  }
  validateCandidateCount(inputs.length);

  const candidates = new Map<string, EndpointCandidate>();
  for (const input of inputs) {
    const candidate = await createEndpointCandidate(input.socketPath, input.source, input.label);
    if (!candidates.has(candidate.endpointId)) {
      candidates.set(candidate.endpointId, candidate);
    }
  }
  return [...candidates.values()];
}

export async function discoverSessions(
  options: DiscoverSessionsOptions,
): Promise<EndpointDiscoveryResult[]> {
  validateCandidateCount(options.candidates.length);
  const limit = validateThreadListLimit(options.limit ?? 50, 'Session discovery limit');
  const concurrency = validateDiscoveryConcurrency(options.concurrency ?? 4);
  const requestTimeoutMs = validatePositiveSafeInteger(
    options.requestTimeoutMs ?? 20_000,
    'Discovery request timeout',
  );
  const discoveryTimeoutMs = validatePositiveSafeInteger(
    options.discoveryTimeoutMs ?? 2_000,
    'Discovery timeout',
  );
  const limitMode = validateLimitMode(options.limitMode);
  if (options.registerSuccessfulExplicit === true && options.store === undefined) {
    throw new Error('Successful explicit registration requires a local state store');
  }
  const candidates = await Promise.all(
    options.candidates.map((candidate) => validateEndpointCandidate(candidate)),
  );
  const results = new Array<EndpointDiscoveryResult>(candidates.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < candidates.length) {
      const index = nextIndex;
      nextIndex += 1;
      const candidate = candidates[index];
      if (candidate === undefined) {
        continue;
      }
      results[index] = await probeCandidate(candidate, {
        limit,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.searchTerm === undefined ? {} : { searchTerm: options.searchTerm }),
        requestTimeoutMs,
        discoveryTimeoutMs,
      });
      if (
        results[index]?.status === 'reachable' &&
        candidate.source === 'explicit' &&
        options.registerSuccessfulExplicit === true &&
        options.store !== undefined
      ) {
        const registration = await registerEndpointIfCapacity(options.store, candidate);
        results[index] = { ...results[index], registration };
      }
    }
  }

  const workerCount = Math.min(concurrency, candidates.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return limitMode === 'per-endpoint' ? results : applyGlobalLimit(results, limit);
}

export async function probeEndpoint(
  candidate: EndpointCandidate,
  options: {
    readonly requestTimeoutMs?: number;
    readonly discoveryTimeoutMs?: number;
  } = {},
): Promise<EndpointDiscoveryResult> {
  const validatedCandidate = await validateEndpointCandidate(candidate);
  return probeCandidate(validatedCandidate, {
    limit: 1,
    requestTimeoutMs: validatePositiveSafeInteger(
      options.requestTimeoutMs ?? 20_000,
      'Discovery request timeout',
    ),
    discoveryTimeoutMs: validatePositiveSafeInteger(
      options.discoveryTimeoutMs ?? 2_000,
      'Discovery timeout',
    ),
  });
}

export function sessionProjectName(thread: CodexThread): string | null {
  return thread.cwd === null || thread.cwd === undefined ? null : basename(thread.cwd);
}

export { toRegisteredEndpoint } from './register-endpoint.js';

async function probeCandidate(
  candidate: EndpointCandidate,
  options: ListThreadsOptions & {
    readonly requestTimeoutMs: number;
    readonly discoveryTimeoutMs: number;
  },
): Promise<EndpointDiscoveryResult> {
  const client = new AppServerClient({
    socketPath: candidate.socketPath,
    requestTimeoutMs: Math.min(options.requestTimeoutMs, options.discoveryTimeoutMs),
    connectTimeoutMs: options.discoveryTimeoutMs,
  });
  try {
    await client.connect();
    const threads = await listThreads(client, {
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.searchTerm === undefined ? {} : { searchTerm: options.searchTerm }),
    });
    return {
      endpointId: candidate.endpointId,
      source: candidate.source,
      ...(candidate.label === undefined ? {} : { label: candidate.label }),
      status: 'reachable',
      sessions: threads.map((thread) => ({
        endpointId: candidate.endpointId,
        address: formatSessionAddress(candidate.endpointId, thread.id),
        thread,
      })),
    };
  } catch (error) {
    return {
      endpointId: candidate.endpointId,
      source: candidate.source,
      ...(candidate.label === undefined ? {} : { label: candidate.label }),
      status: 'unreachable',
      sessions: [],
      error: error instanceof Error ? error : new Error(String(error)),
    };
  } finally {
    await client.close();
  }
}

function validateCandidateCount(count: number): void {
  if (count > MAX_DISCOVERY_ENDPOINTS) {
    throw new Error(`Endpoint discovery is limited to ${MAX_DISCOVERY_ENDPOINTS} candidates`);
  }
}

function validateLimitMode(value: DiscoverSessionsOptions['limitMode']): 'global' | 'per-endpoint' {
  if (value === undefined || value === 'global') {
    return 'global';
  }
  if (value === 'per-endpoint') {
    return value;
  }
  throw new Error('Discovery limit mode is invalid');
}

function applyGlobalLimit(
  results: readonly EndpointDiscoveryResult[],
  limit: number,
): EndpointDiscoveryResult[] {
  let remaining = limit;
  return results.map((result) => {
    const sessions = result.sessions.slice(0, remaining);
    remaining -= sessions.length;
    return { ...result, sessions };
  });
}
