import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path';
import { validateEndpointId } from '../domain/endpoints.js';
import {
  validateNonBlankString,
  validatePositiveSafeInteger,
  validateThreadId,
} from '../domain/primitives.js';

export interface EnvironmentConfig {
  readonly codexHome: string;
  readonly defaultSocketPath: string;
  readonly peerSocketPath?: string;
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

function controlSocket(home: string): string {
  return join(home, 'app-server-control', 'app-server-control.sock');
}

function intercomState(home: string): string {
  return join(home, 'agent-session-intercom', 'state.json');
}

function profileSettings(home: string, profiles: string | undefined) {
  const isolated = { statePath: intercomState(home) };
  if (profiles === undefined) return isolated;
  const paths = profiles.split(delimiter);
  const [first, second] = paths;
  if (
    paths.length !== 2 ||
    !first ||
    !second ||
    !isAbsolute(first) ||
    !isAbsolute(second) ||
    resolve(first) === resolve(second)
  ) {
    throw new Error('AGENT_SESSION_INTERCOM_PROFILES requires two distinct absolute profile paths');
  }
  const current = resolve(home);
  if (current !== resolve(first) && current !== resolve(second)) return isolated;
  if (lstatSync(intercomState(second), { throwIfNoEntry: false })) {
    throw new Error(
      'Second profile has separate Intercom state. Unset AGENT_SESSION_INTERCOM_PROFILES to keep using it independently.',
    );
  }
  return {
    statePath: intercomState(first),
    peerSocketPath: controlSocket(current === resolve(first) ? second : first),
  };
}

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
  const defaultSocketPath = controlSocket(codexHome);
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
    ...profileSettings(codexHome, environment.AGENT_SESSION_INTERCOM_PROFILES),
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
