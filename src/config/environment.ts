import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  validateNonBlankString,
  validatePositiveSafeInteger,
  validateThreadId,
} from '../domain/primitives.js';

export interface EnvironmentConfig {
  readonly socketPath: string;
  readonly defaultProjectName: string;
  readonly requestTimeoutMs: number;
  readonly senderThreadId?: string;
}

export function loadEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): EnvironmentConfig {
  const codexRoot =
    environment.CODEX_HOME === undefined
      ? join(homedir(), '.codex')
      : validateNonBlankString(environment.CODEX_HOME, 'CODEX_HOME');
  const timeoutValue = environment.AGENT_SESSION_INTERCOM_TIMEOUT_MS ?? '20000';
  const requestTimeoutMs = validatePositiveSafeInteger(
    Number(timeoutValue),
    'AGENT_SESSION_INTERCOM_TIMEOUT_MS',
  );
  const senderThreadId = environment.CODEX_THREAD_ID?.trim();
  const socketPath = validateNonBlankString(
    environment.CODEX_APP_SERVER_SOCKET ??
      join(codexRoot, 'app-server-control', 'app-server-control.sock'),
    'CODEX_APP_SERVER_SOCKET',
  );

  return {
    socketPath,
    defaultProjectName: basename(cwd) || 'root',
    requestTimeoutMs,
    ...(senderThreadId === undefined || senderThreadId.length === 0
      ? {}
      : { senderThreadId: validateThreadId(senderThreadId, 'CODEX_THREAD_ID') }),
  };
}
