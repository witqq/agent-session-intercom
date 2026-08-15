import type { EnvironmentConfig } from '../config/environment.js';
import type { EndpointThreadAddress } from '../domain/envelope.js';
import { validateEndpointId } from '../domain/endpoints.js';
import { validateThreadId } from '../domain/primitives.js';
import type { LocalStateStore } from '../state/local-state.js';
import { collectEndpointCandidates } from './discover-sessions.js';
import { inspectThreadMembership } from './resolve-target.js';

export interface ResolveSourceOptions {
  readonly sourceThreadId: string;
  readonly sourceEndpointId?: string;
  readonly allowEndpointInference: boolean;
  readonly environment: EnvironmentConfig;
  readonly store: LocalStateStore;
  readonly explicitSocketPath?: string;
}

export async function resolveSource(options: ResolveSourceOptions): Promise<EndpointThreadAddress> {
  const threadId = validateThreadId(options.sourceThreadId, 'Sender thread id');
  const candidates = await collectEndpointCandidates({
    environment: options.environment,
    store: options.store,
    ...(options.explicitSocketPath === undefined
      ? {}
      : { explicitSocketPaths: [options.explicitSocketPath] }),
  });
  if (options.sourceEndpointId !== undefined) {
    const endpointId = validateEndpointId(options.sourceEndpointId, 'Source endpoint id');
    const endpoint = candidates.find((candidate) => candidate.endpointId === endpointId);
    if (endpoint === undefined) {
      throw new Error('Source endpoint is not registered or configured');
    }
    const [membership] = await inspectThreadMembership([endpoint], threadId, options.environment);
    if (membership?.status !== 'found') {
      throw new Error('Sender thread is not uniquely addressable on the selected source endpoint');
    }
    return { scheme: 'codex-thread', endpointId, threadId };
  }

  if (!options.allowEndpointInference) {
    throw new Error('An explicit --from-thread also requires --from-endpoint');
  }
  const membership = await inspectThreadMembership(candidates, threadId, options.environment);
  if (membership.some((result) => result.status === 'indeterminate')) {
    throw new Error('Cannot establish a unique source endpoint for CODEX_THREAD_ID');
  }
  const matching = membership.filter((result) => result.status === 'found');
  if (matching.length !== 1 || matching[0] === undefined) {
    throw new Error('CODEX_THREAD_ID must exist on exactly one reachable app-server endpoint');
  }
  return { scheme: 'codex-thread', endpointId: matching[0].endpointId, threadId };
}
