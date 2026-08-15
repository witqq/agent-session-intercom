import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { validateEndpointId } from '../domain/endpoints.js';
import {
  validateNonBlankString,
  validatePositiveSafeInteger,
  validateThreadId,
} from '../domain/primitives.js';

export interface EnvironmentConfig {
  readonly codexHome: string;
  readonly defaultSocketPath: string;
  readonly environmentSocketPath?: string;
  readonly socketPath: string;
  readonly socketSource: 'default' | 'environment';
  readonly statePath: string;
  readonly defaultProjectName: string;
  readonly requestTimeoutMs: number;
  readonly discoveryTimeoutMs: number;
  readonly discoveryConcurrency: number;
  readonly senderThreadId?: string;
  readonly sourceEndpointId?: string;
}

export const MAX_DISCOVERY_CONCURRENCY = 16;

export function validateDiscoveryConcurrency(
  value: number,
  label = 'Discovery concurrency',
): number {
  const concurrency = validatePositiveSafeInteger(value, label);
  if (concurrency > MAX_DISCOVERY_CONCURRENCY) {
    throw new Error(`${label} must not exceed ${MAX_DISCOVERY_CONCURRENCY}`);
  }
  return concurrency;
}

export function loadEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): EnvironmentConfig {
  const codexHome =
    environment.CODEX_HOME === undefined
      ? join(homedir(), '.codex')
      : validateNonBlankString(environment.CODEX_HOME, 'CODEX_HOME');
  const timeoutValue = environment.AGENT_SESSION_INTERCOM_TIMEOUT_MS ?? '20000';
  const requestTimeoutMs = validatePositiveSafeInteger(
    Number(timeoutValue),
    'AGENT_SESSION_INTERCOM_TIMEOUT_MS',
  );
  const discoveryTimeoutMs = validatePositiveSafeInteger(
    Number(environment.AGENT_SESSION_INTERCOM_DISCOVERY_TIMEOUT_MS ?? '2000'),
    'AGENT_SESSION_INTERCOM_DISCOVERY_TIMEOUT_MS',
  );
  const discoveryConcurrency = validateDiscoveryConcurrency(
    Number(environment.AGENT_SESSION_INTERCOM_DISCOVERY_CONCURRENCY ?? '4'),
    'AGENT_SESSION_INTERCOM_DISCOVERY_CONCURRENCY',
  );
  const senderThreadId = environment.CODEX_THREAD_ID?.trim();
  const sourceEndpointId = environment.AGENT_SESSION_INTERCOM_SOURCE_ENDPOINT?.trim();
  const configuredSocketPath = environment.CODEX_APP_SERVER_SOCKET;
  const defaultSocketPath = join(codexHome, 'app-server-control', 'app-server-control.sock');
  const socketPath = validateNonBlankString(
    configuredSocketPath ?? defaultSocketPath,
    'CODEX_APP_SERVER_SOCKET',
  );

  return {
    codexHome,
    defaultSocketPath,
    ...(configuredSocketPath === undefined ? {} : { environmentSocketPath: socketPath }),
    socketPath,
    socketSource: configuredSocketPath === undefined ? 'default' : 'environment',
    statePath: join(codexHome, 'agent-session-intercom', 'state.json'),
    defaultProjectName: basename(cwd) || 'root',
    requestTimeoutMs,
    discoveryTimeoutMs,
    discoveryConcurrency,
    ...(senderThreadId === undefined || senderThreadId.length === 0
      ? {}
      : { senderThreadId: validateThreadId(senderThreadId, 'CODEX_THREAD_ID') }),
    ...(sourceEndpointId === undefined || sourceEndpointId.length === 0
      ? {}
      : { sourceEndpointId: validateEndpointId(sourceEndpointId, 'Source endpoint id') }),
  };
}
