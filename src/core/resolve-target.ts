import { AppServerClient } from '../app-server/client.js';
import { findThreadById, type ThreadMembershipResult } from '../app-server/threads.js';
import { type EnvironmentConfig, validateDiscoveryConcurrency } from '../config/environment.js';
import {
  createEndpointCandidate,
  parseSessionAddress,
  type EndpointCandidate,
  validateEndpointId,
} from '../domain/endpoints.js';
import { validateThreadId } from '../domain/primitives.js';
import type { LocalStateStore } from '../state/local-state.js';
import { collectEndpointCandidates } from './discover-sessions.js';

export interface ResolveTargetOptions {
  readonly address: string;
  readonly environment: EnvironmentConfig;
  readonly store: LocalStateStore;
  readonly explicitSocketPath?: string;
}

export interface ResolvedTarget {
  readonly endpoint: EndpointCandidate;
  readonly threadId: string;
}

export async function resolveTarget(options: ResolveTargetOptions): Promise<ResolvedTarget> {
  const contact = await options.store.getContact(options.address);
  if (contact !== undefined) {
    if (options.explicitSocketPath !== undefined) {
      const explicitEndpoint = await createEndpointCandidate(
        options.explicitSocketPath,
        'explicit',
      );
      if (explicitEndpoint.endpointId !== contact.endpointId) {
        throw new Error('Contact target does not match --socket');
      }
      return { endpoint: explicitEndpoint, threadId: contact.threadId };
    }
    return {
      endpoint: await resolveEndpointById(contact.endpointId, options),
      threadId: contact.threadId,
    };
  }
  const parsedAddress = parseSessionAddress(options.address);
  if (options.explicitSocketPath !== undefined) {
    const endpoint = await createEndpointCandidate(options.explicitSocketPath, 'explicit');
    if (parsedAddress !== null && parsedAddress.endpointId !== endpoint.endpointId) {
      throw new Error('Endpoint-aware target does not match --socket');
    }
    return {
      endpoint,
      threadId:
        parsedAddress === null
          ? validateThreadId(options.address, 'Target thread id')
          : parsedAddress.threadId,
    };
  }

  const candidates = await collectEndpointCandidates({
    environment: options.environment,
    store: options.store,
  });
  if (parsedAddress !== null) {
    const endpoint = candidates.find(
      (candidate) => candidate.endpointId === parsedAddress.endpointId,
    );
    if (endpoint === undefined) {
      throw new Error('Endpoint-aware target refers to an unknown endpoint');
    }
    return { endpoint, threadId: parsedAddress.threadId };
  }

  const threadId = validateThreadId(options.address, 'Target thread id');
  const membership = await inspectThreadMembership(candidates, threadId, options.environment);
  if (membership.some((result) => result.status === 'indeterminate')) {
    throw new Error(
      'Cannot establish target thread uniqueness across reachable app-server endpoints; use an endpoint-aware address or pass --socket',
    );
  }
  const matchingEndpointIds = membership.flatMap((result) =>
    result.status === 'found' ? [result.endpointId] : [],
  );
  if (matchingEndpointIds.length > 1) {
    throw new Error(
      'Target thread id is ambiguous across app-server endpoints; pass --socket or use an endpoint-aware address',
    );
  }
  if (matchingEndpointIds.length === 1) {
    const endpoint = candidates.find(
      (candidate) => candidate.endpointId === matchingEndpointIds[0],
    );
    if (endpoint === undefined) {
      throw new Error('Resolved target endpoint is unavailable');
    }
    return { endpoint, threadId };
  }

  return {
    endpoint: await createEndpointCandidate(
      options.environment.socketPath,
      options.environment.socketSource,
    ),
    threadId,
  };
}

export async function resolveEndpointById(
  endpointId: string,
  options: Pick<ResolveTargetOptions, 'environment' | 'store'>,
): Promise<EndpointCandidate> {
  const validatedEndpointId = validateEndpointId(endpointId);
  const candidates = await collectEndpointCandidates({
    environment: options.environment,
    store: options.store,
  });
  const endpoint = candidates.find((candidate) => candidate.endpointId === validatedEndpointId);
  if (endpoint === undefined) {
    throw new Error('Endpoint-aware target refers to an unknown endpoint');
  }
  return endpoint;
}

export type EndpointMembership =
  | { readonly endpointId: string; readonly status: 'unreachable' }
  | ({ readonly endpointId: string } & ThreadMembershipResult);

export async function inspectThreadMembership(
  candidates: readonly EndpointCandidate[],
  threadId: string,
  environment: EnvironmentConfig,
): Promise<EndpointMembership[]> {
  const concurrency = validateDiscoveryConcurrency(environment.discoveryConcurrency);
  const results = new Array<EndpointMembership>(candidates.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < candidates.length) {
      const index = nextIndex;
      nextIndex += 1;
      const candidate = candidates[index];
      if (candidate === undefined) {
        continue;
      }
      const client = new AppServerClient({
        socketPath: candidate.socketPath,
        requestTimeoutMs: Math.min(environment.requestTimeoutMs, environment.discoveryTimeoutMs),
        connectTimeoutMs: environment.discoveryTimeoutMs,
      });
      try {
        await client.connect();
      } catch {
        results[index] = { endpointId: candidate.endpointId, status: 'unreachable' };
        await client.close();
        continue;
      }
      try {
        const result = await findThreadById(client, threadId);
        results[index] = { endpointId: candidate.endpointId, ...result };
      } catch {
        results[index] = { endpointId: candidate.endpointId, status: 'indeterminate' };
      } finally {
        await client.close();
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker()),
  );
  return results;
}
