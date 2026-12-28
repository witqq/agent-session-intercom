import { basename } from 'node:path';
import { AppServerClient } from '../app-server/client.js';
import type { CodexThread } from '../app-server/schemas.js';
import {
  listThreads,
  includeLoadedThreads,
  scanThreadCatalog,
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

// 62 registered endpoints, two profiles, an environment socket and a one-off override.
export const MAX_DISCOVERY_ENDPOINTS = 66;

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
  readonly profile?: EndpointCandidate['profile'];
  readonly source: EndpointSource;
  readonly label?: string;
  readonly status: 'reachable' | 'unreachable';
  readonly sessions: readonly DiscoveredSession[];
  readonly error?: Error;
  readonly registration?: EndpointRegistrationStatus;
  readonly complete?: boolean;
}

export interface DiscoverCompleteSessionsOptions {
  readonly candidates: readonly EndpointCandidate[];
  readonly requestTimeoutMs?: number;
  readonly discoveryTimeoutMs?: number;
  readonly concurrency?: number;
}

export async function collectEndpointCandidates(
  options: CollectEndpointCandidatesOptions,
): Promise<EndpointCandidate[]> {
  const inputs: Array<{
    socketPath: string;
    source: EndpointSource;
    profile?: 'current' | 'peer';
    label?: string;
  }> = [];
  for (const socketPath of options.explicitSocketPaths ?? []) {
    inputs.push({ socketPath, source: 'explicit' });
  }
  if (options.explicitOnly !== true) {
    inputs.push({
      socketPath: options.environment.defaultSocketPath,
      source: 'default',
      ...(options.environment.peerSocketPath ? { profile: 'current' as const } : {}),
    });
    if (options.environment.peerSocketPath !== undefined) {
      inputs.push({
        socketPath: options.environment.peerSocketPath,
        source: 'environment',
        profile: 'peer',
      });
    }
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
    const existing = candidates.get(candidate.endpointId);
    if (input.profile && !existing?.profile) {
      candidates.set(candidate.endpointId, { ...(existing ?? candidate), profile: input.profile });
    } else if (!existing) {
      candidates.set(candidate.endpointId, candidate);
    }
  }
  const selected = [...candidates.values()];
  return options.environment.peerSocketPath
    ? selected.map((candidate) => ({ ...candidate, includeLoaded: true }))
    : selected;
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
  const results = await mapCandidatesConcurrently(candidates, concurrency, async (candidate) => {
    let result = await probeCandidate(candidate, {
      limit,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.searchTerm === undefined ? {} : { searchTerm: options.searchTerm }),
      requestTimeoutMs,
      discoveryTimeoutMs,
    });
    if (
      result.status === 'reachable' &&
      candidate.source === 'explicit' &&
      options.registerSuccessfulExplicit === true &&
      options.store !== undefined
    ) {
      const registration = await registerEndpointIfCapacity(options.store, candidate);
      result = { ...result, registration };
    }
    return result;
  });

  return limitMode === 'per-endpoint' ? results : applyGlobalLimit(results, limit);
}

export async function discoverCompleteSessions(
  options: DiscoverCompleteSessionsOptions,
): Promise<EndpointDiscoveryResult[]> {
  validateCandidateCount(options.candidates.length);
  const concurrency = validateDiscoveryConcurrency(options.concurrency ?? 4);
  const requestTimeoutMs = validatePositiveSafeInteger(
    options.requestTimeoutMs ?? 20_000,
    'Discovery request timeout',
  );
  const discoveryTimeoutMs = validatePositiveSafeInteger(
    options.discoveryTimeoutMs ?? 2_000,
    'Discovery timeout',
  );
  const candidates = await Promise.all(
    options.candidates.map((candidate) => validateEndpointCandidate(candidate)),
  );
  return mapCandidatesConcurrently(candidates, concurrency, (candidate) =>
    probeCompleteCandidate(candidate, {
      requestTimeoutMs,
      discoveryTimeoutMs,
    }),
  );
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
    requestTimeoutMs: options.requestTimeoutMs,
    connectTimeoutMs: options.discoveryTimeoutMs,
  });
  try {
    await client.connect();
    const indexed = await listThreads(client, {
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.searchTerm === undefined ? {} : { searchTerm: options.searchTerm }),
    });
    const threads = candidate.includeLoaded
      ? await includeLoadedThreads(client, indexed, options)
      : indexed;
    return {
      endpointId: candidate.endpointId,
      profile: candidate.profile,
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
    return unreachableResult(candidate, error);
  } finally {
    await client.close();
  }
}

async function probeCompleteCandidate(
  candidate: EndpointCandidate,
  options: {
    readonly requestTimeoutMs: number;
    readonly discoveryTimeoutMs: number;
  },
): Promise<EndpointDiscoveryResult> {
  const client = new AppServerClient({
    socketPath: candidate.socketPath,
    requestTimeoutMs: options.requestTimeoutMs,
    connectTimeoutMs: options.discoveryTimeoutMs,
  });
  try {
    await client.connect();
  } catch (error) {
    await client.close();
    return unreachableResult(candidate, error);
  }
  try {
    const catalog = await scanThreadCatalog(client);
    const threads =
      candidate.includeLoaded && catalog.status === 'complete'
        ? await includeLoadedThreads(client, catalog.threads)
        : catalog.threads;
    return {
      endpointId: candidate.endpointId,
      profile: candidate.profile,
      source: candidate.source,
      ...(candidate.label === undefined ? {} : { label: candidate.label }),
      status: 'reachable',
      complete: catalog.status === 'complete',
      sessions: threads.map((thread) => ({
        endpointId: candidate.endpointId,
        address: formatSessionAddress(candidate.endpointId, thread.id),
        thread,
      })),
    };
  } catch {
    return {
      endpointId: candidate.endpointId,
      profile: candidate.profile,
      source: candidate.source,
      status: 'reachable',
      complete: false,
      sessions: [],
    };
  } finally {
    await client.close();
  }
}

function unreachableResult(candidate: EndpointCandidate, error: unknown): EndpointDiscoveryResult {
  return {
    endpointId: candidate.endpointId,
    profile: candidate.profile,
    source: candidate.source,
    ...(candidate.label === undefined ? {} : { label: candidate.label }),
    status: 'unreachable',
    sessions: [],
    error: error instanceof Error ? error : new Error(String(error)),
  };
}

async function mapCandidatesConcurrently<T>(
  candidates: readonly EndpointCandidate[],
  concurrency: number,
  operation: (candidate: EndpointCandidate) => Promise<T>,
): Promise<T[]> {
  const results = new Array<T>(candidates.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < candidates.length) {
      const index = nextIndex;
      nextIndex += 1;
      const candidate = candidates[index];
      if (candidate !== undefined) {
        results[index] = await operation(candidate);
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker()),
  );
  return results;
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
  // Allocate one row per non-empty endpoint each round, retaining local recency order.
  const counts = new Map<EndpointDiscoveryResult, number>();
  let remaining = limit;
  for (let row = 0; remaining > 0; row += 1) {
    const before = remaining;
    for (const result of results) {
      if (result.sessions.length <= row) continue;
      counts.set(result, row + 1);
      remaining -= 1;
      if (remaining === 0) break;
    }
    if (remaining === before) break;
  }
  return results.map((result) => ({
    ...result,
    sessions: result.sessions.slice(0, counts.get(result) ?? 0),
  }));
}
