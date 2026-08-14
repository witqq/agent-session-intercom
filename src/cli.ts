#!/usr/bin/env node

import { Command, CommanderError, Option } from 'commander';
import { AppServerClient } from './app-server/client.js';
import { validateThreadListLimit } from './app-server/threads.js';
import { loadEnvironment } from './config/environment.js';
import {
  collectEndpointCandidates,
  discoverSessions,
  probeEndpoint,
  sessionProjectName,
} from './core/discover-sessions.js';
import {
  registerEndpointIfCapacity,
  toRegisteredEndpoint,
  type EndpointRegistrationStatus,
} from './core/register-endpoint.js';
import { sendMessage } from './core/send-message.js';
import { resolveTarget } from './core/resolve-target.js';
import { createEndpointCandidate, validateEndpointId } from './domain/endpoints.js';
import { validateNonBlankString } from './domain/primitives.js';
import { LocalStateStore } from './state/local-state.js';

interface OutputOptions {
  readonly json?: boolean;
  readonly ndjson?: boolean;
}

interface ConnectionOptions {
  readonly socket?: string;
}

interface SessionsOptions extends OutputOptions, ConnectionOptions {
  readonly cwd?: string;
  readonly search?: string;
  readonly limit: string;
}

interface SendOptions extends OutputOptions, ConnectionOptions {
  readonly fromThread?: string;
  readonly fromProject?: string;
  readonly fromLabel?: string;
}

interface EndpointAddOptions extends OutputOptions {
  readonly label?: string;
}

type EndpointOutputOptions = OutputOptions;

interface ClientOperationResult<T> {
  readonly value: T;
  readonly registration?: EndpointRegistrationStatus;
}

function assertOutputMode(options: OutputOptions): void {
  if (options.json === true && options.ndjson === true) {
    throw new Error('--json and --ndjson are mutually exclusive');
  }
}

function printValue(value: unknown, options: OutputOptions, human: string): void {
  if (options.json === true || options.ndjson === true) {
    process.stdout.write(`${JSON.stringify(value)}\n`);
    return;
  }
  process.stdout.write(`${human}\n`);
}

async function withClient<T>(
  options: ConnectionOptions,
  environment: ReturnType<typeof loadEnvironment>,
  operation: (client: AppServerClient) => Promise<T>,
  registerExplicitSocket = options.socket !== undefined,
): Promise<ClientOperationResult<T>> {
  const socketPath = options.socket ?? environment.socketPath;
  const client = new AppServerClient({
    socketPath,
    requestTimeoutMs: environment.requestTimeoutMs,
  });
  await client.connect();
  try {
    let registration: ClientOperationResult<T>['registration'];
    if (options.socket !== undefined && registerExplicitSocket) {
      const candidate = await createEndpointCandidate(options.socket, 'explicit');
      registration = await registerEndpointIfCapacity(
        new LocalStateStore(environment.statePath),
        candidate,
      );
    }
    const value = await operation(client);
    return { value, ...(registration === undefined ? {} : { registration }) };
  } finally {
    await client.close();
  }
}

const program = new Command()
  .name('agent-session-intercom')
  .description('Communicate with agents in existing Codex app-server sessions')
  .version('0.1.0')
  .exitOverride()
  .configureOutput({ writeErr: () => undefined });

program
  .command('sessions')
  .description('List addressable Codex sessions without loading them')
  .option('--socket <path>', 'existing Codex app-server Unix socket path')
  .option('--cwd <path>', 'filter by exact session working directory')
  .option('--search <text>', 'filter by session title')
  .addOption(new Option('--limit <count>', 'maximum sessions to return').default('50'))
  .option('--json', 'emit one JSON result')
  .option('--ndjson', 'emit a JSON line')
  .action(async (options: SessionsOptions) => {
    assertOutputMode(options);
    const limit = validateThreadListLimit(Number(options.limit), '--limit');
    const environment = loadEnvironment();
    const store = new LocalStateStore(environment.statePath);
    const candidates = await collectEndpointCandidates({
      environment,
      store,
      ...(options.socket === undefined ? {} : { explicitSocketPaths: [options.socket] }),
      explicitOnly: options.socket !== undefined,
    });
    const endpoints = await discoverSessions({
      candidates,
      store,
      registerSuccessfulExplicit: options.socket !== undefined,
      limit,
      requestTimeoutMs: environment.requestTimeoutMs,
      discoveryTimeoutMs: environment.discoveryTimeoutMs,
      concurrency: environment.discoveryConcurrency,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.search === undefined ? {} : { searchTerm: options.search }),
    });
    if (options.socket !== undefined && endpoints[0]?.status === 'unreachable') {
      throw endpoints[0].error ?? new Error('Codex app-server endpoint is unreachable');
    }
    const result = {
      type: 'session-list',
      version: 1,
      endpoints: endpoints.map((endpoint) => ({
        endpointId: endpoint.endpointId,
        source: endpoint.source,
        status: endpoint.status,
        ...(endpoint.label === undefined ? {} : { label: endpoint.label }),
        ...(endpoint.registration === undefined ? {} : { registration: endpoint.registration }),
      })),
      sessions: endpoints.flatMap((endpoint) =>
        endpoint.sessions.map((session) => ({
          endpointId: session.endpointId,
          address: session.address,
          threadId: session.thread.id,
          name: session.thread.name ?? null,
          project: sessionProjectName(session.thread),
          status: session.thread.status.type,
          updatedAt: session.thread.updatedAt ?? null,
        })),
      ),
    };
    const unreachableLines = result.endpoints
      .filter((endpoint) => endpoint.status === 'unreachable')
      .map(
        (endpoint) =>
          `Endpoint ${endpoint.endpointId}\t${endpoint.source}\tunreachable${endpoint.label === undefined ? '' : `\t${endpoint.label}`}`,
      );
    const registrationLines = result.endpoints
      .filter((endpoint) => endpoint.registration === 'registry-full')
      .map(
        (endpoint) => `Endpoint ${endpoint.endpointId}\treachable\tnot persisted: registry full`,
      );
    const sessionLines = result.sessions.map(
      (session) =>
        `${session.address}\t${session.status}\t${session.project ?? '-'}\t${session.name ?? '-'}`,
    );
    const human = [...unreachableLines, ...registrationLines, ...sessionLines].join('\n');
    printValue(result, options, human || 'No sessions found.');
  });

program
  .command('send')
  .description('Send one addressed message to a Codex session')
  .argument('<target>', 'target thread id or endpoint-aware session address')
  .argument('<message>', 'message text')
  .option('--from-thread <thread-id>', 'override sender thread id and reply address')
  .option('--from-project <name>', 'sender project name')
  .option('--from-label <label>', 'human-readable sender label')
  .option('--socket <path>', 'existing Codex app-server Unix socket path')
  .option('--json', 'emit one JSON result')
  .option('--ndjson', 'emit a JSON line')
  .action(async (target: string, message: string, options: SendOptions) => {
    assertOutputMode(options);
    validateNonBlankString(target, 'Target thread id');
    const environment = loadEnvironment();
    const senderThreadId = options.fromThread?.trim() || environment.senderThreadId;
    if (senderThreadId === undefined) {
      throw new Error(
        'Sender thread id is unavailable; pass --from-thread or run inside Codex with CODEX_THREAD_ID',
      );
    }
    const store = new LocalStateStore(environment.statePath);
    const resolvedTarget = await resolveTarget({
      address: target,
      environment,
      store,
      ...(options.socket === undefined ? {} : { explicitSocketPath: options.socket }),
    });
    const clientResult = await withClient(
      { socket: resolvedTarget.endpoint.socketPath },
      environment,
      (client) =>
        sendMessage(client, {
          targetThreadId: resolvedTarget.threadId,
          text: message,
          sender: {
            kind: 'codex-agent',
            threadId: senderThreadId,
            project: { name: options.fromProject ?? environment.defaultProjectName },
            ...(options.fromLabel === undefined ? {} : { label: options.fromLabel }),
          },
        }),
      options.socket !== undefined,
    );
    const result = clientResult.value;
    const output = {
      type: 'message-accepted',
      version: 1,
      messageId: result.envelope.messageId,
      targetThreadId: result.targetThreadId,
      turnId: result.turnId,
      acceptedBy: result.acceptedBy,
      replyTo: result.envelope.replyTo,
      sender: result.envelope.sender,
      ...(clientResult.registration === undefined
        ? {}
        : { endpointRegistration: clientResult.registration }),
    };
    printValue(
      output,
      options,
      `Message ${output.messageId} accepted by ${output.acceptedBy} for ${output.targetThreadId}.${
        clientResult.registration === 'registry-full'
          ? ' Endpoint was not persisted because the registry is full.'
          : ''
      }`,
    );
  });

const endpointsCommand = program
  .command('endpoints')
  .description('Manage durable existing app-server Unix endpoints');

endpointsCommand
  .command('add')
  .description('Validate and register an existing app-server Unix endpoint')
  .argument('<socket-path>', 'existing app-server Unix socket path')
  .option('--label <label>', 'stable local endpoint label')
  .option('--json', 'emit one JSON result')
  .option('--ndjson', 'emit a JSON line')
  .action(async (socketPath: string, options: EndpointAddOptions) => {
    assertOutputMode(options);
    const environment = loadEnvironment();
    const candidate = await createEndpointCandidate(socketPath, 'explicit', options.label);
    const probe = await probeEndpoint(candidate, {
      requestTimeoutMs: environment.requestTimeoutMs,
      discoveryTimeoutMs: environment.discoveryTimeoutMs,
    });
    if (probe.status === 'unreachable') {
      throw probe.error ?? new Error('Codex app-server endpoint is unreachable');
    }
    const endpoint = await new LocalStateStore(environment.statePath).addEndpoint(
      await toRegisteredEndpoint(candidate),
    );
    const result = {
      type: 'endpoint-added',
      version: 1,
      endpointId: endpoint.endpointId,
      status: 'reachable',
      ...(endpoint.label === undefined ? {} : { label: endpoint.label }),
    };
    printValue(result, options, `Registered endpoint ${endpoint.endpointId}.`);
  });

endpointsCommand
  .command('list')
  .description('List registered app-server endpoints')
  .option('--json', 'emit one JSON result')
  .option('--ndjson', 'emit a JSON line')
  .action(async (options: EndpointOutputOptions) => {
    assertOutputMode(options);
    const environment = loadEnvironment();
    const store = new LocalStateStore(environment.statePath);
    const registered = await store.listEndpoints();
    const candidates = await Promise.all(
      registered.map((endpoint) =>
        createEndpointCandidate(endpoint.socketPath, 'registered', endpoint.label),
      ),
    );
    const discovered = await discoverSessions({
      candidates,
      limit: 1,
      requestTimeoutMs: environment.requestTimeoutMs,
      discoveryTimeoutMs: environment.discoveryTimeoutMs,
      concurrency: environment.discoveryConcurrency,
    });
    const result = {
      type: 'endpoint-list',
      version: 1,
      endpoints: discovered.map((endpoint) => ({
        endpointId: endpoint.endpointId,
        status: endpoint.status,
        ...(endpoint.label === undefined ? {} : { label: endpoint.label }),
      })),
    };
    const human = result.endpoints
      .map((endpoint) => `${endpoint.endpointId}\t${endpoint.status}\t${endpoint.label ?? '-'}`)
      .join('\n');
    printValue(result, options, human || 'No registered endpoints.');
  });

endpointsCommand
  .command('remove')
  .description('Remove an unreferenced registered endpoint')
  .argument('<endpoint-id>', 'stable endpoint id')
  .option('--json', 'emit one JSON result')
  .option('--ndjson', 'emit a JSON line')
  .action(async (endpointId: string, options: EndpointOutputOptions) => {
    assertOutputMode(options);
    const validatedEndpointId = validateEndpointId(endpointId);
    const environment = loadEnvironment();
    const removed = await new LocalStateStore(environment.statePath).removeEndpoint(
      validatedEndpointId,
    );
    if (!removed) {
      throw new Error('Registered endpoint was not found');
    }
    const result = {
      type: 'endpoint-removed',
      version: 1,
      endpointId: validatedEndpointId,
    };
    printValue(result, options, `Removed endpoint ${validatedEndpointId}.`);
  });

program.parseAsync().catch((error: unknown) => {
  if (error instanceof CommanderError && error.exitCode === 0) {
    return;
  }
  const rawMessage = error instanceof Error ? error.message : String(error);
  const normalizedMessage = rawMessage.startsWith('error: ')
    ? rawMessage.slice('error: '.length)
    : rawMessage;
  const message = redactAbsolutePaths(normalizedMessage, error);
  process.stderr.write(`${JSON.stringify({ type: 'error', version: 1, message })}\n`);
  process.exitCode = 1;
});

function redactAbsolutePaths(message: string, error: unknown): string {
  let redacted = message;
  if (typeof error === 'object' && error !== null) {
    const filesystemError = error as NodeJS.ErrnoException & { readonly dest?: unknown };
    for (const path of [filesystemError.path, filesystemError.dest]) {
      if (typeof path === 'string' && path.startsWith('/')) {
        redacted = redacted.split(path).join('<redacted-path>');
      }
    }
  }
  return redacted.replace(/(['"])\/[^'"\r\n]*\1/g, '$1<redacted-path>$1');
}
