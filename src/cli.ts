#!/usr/bin/env node

import { Command, CommanderError, Option } from 'commander';
import { AppServerClient } from './app-server/client.js';
import { classifyAppServerDispatchError } from './app-server/delivery-errors.js';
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
import { deliverReliably } from './core/reliable-delivery.js';
import { resolveSource } from './core/resolve-source.js';
import { dispatchSerializedMessage } from './core/send-message.js';
import { resolveTarget } from './core/resolve-target.js';
import {
  assertMatchingDeliveryRequestDigest,
  deliveryRequestDigest,
  MAX_TTL_MS,
  normalizeDeliveryRequest,
  validateMessageId,
  validateRetryPolicy,
} from './domain/delivery.js';
import { serializeEnvelopeV2 } from './domain/envelope.js';
import {
  createEndpointCandidate,
  parseSessionAddress,
  validateEndpointId,
} from './domain/endpoints.js';
import {
  nonBlankTextSchema,
  validateNonBlankString,
  validatePositiveSafeInteger,
} from './domain/primitives.js';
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
  readonly fromEndpoint?: string;
  readonly fromProject?: string;
  readonly fromLabel?: string;
  readonly messageId?: string;
  readonly correlationId?: string;
  readonly ttlMs: string;
  readonly retryCount: string;
  readonly retryDelayMs: string;
  readonly retryBackoff: string;
  readonly retryJitter: string;
  readonly retryUnknown?: boolean;
}

interface EndpointAddOptions extends OutputOptions {
  readonly label?: string;
}

type EndpointOutputOptions = OutputOptions;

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
  .option('--from-endpoint <endpoint-id>', 'canonical sender app-server endpoint id')
  .option('--from-project <name>', 'sender project name')
  .option('--from-label <label>', 'human-readable sender label')
  .option('--message-id <uuid>', 'stable idempotency key')
  .option('--correlation-id <id>', 'optional caller correlation id')
  .addOption(new Option('--ttl-ms <milliseconds>', 'delivery lifetime').default('300000'))
  .addOption(new Option('--retry-count <count>', 'safe automatic retry count').default('2'))
  .addOption(new Option('--retry-delay-ms <milliseconds>', 'initial retry delay').default('250'))
  .addOption(new Option('--retry-backoff <factor>', 'retry backoff factor').default('2'))
  .addOption(new Option('--retry-jitter <ratio>', 'retry jitter from 0 through 1').default('0.2'))
  .option('--retry-unknown', 'explicitly authorize one retry of an unknown delivery')
  .option('--socket <path>', 'existing Codex app-server Unix socket path')
  .option('--json', 'emit one JSON result')
  .option('--ndjson', 'emit a JSON line')
  .action(async (target: string, message: string, options: SendOptions) => {
    assertOutputMode(options);
    validateNonBlankString(target, 'Target thread id');
    const validatedMessage = nonBlankTextSchema.parse(message);
    const messageId = validateMessageId(options.messageId);
    const ttlMs = validatePositiveSafeInteger(Number(options.ttlMs), '--ttl-ms');
    if (ttlMs > MAX_TTL_MS) {
      throw new Error(`--ttl-ms must not exceed ${MAX_TTL_MS}`);
    }
    const correlationId =
      options.correlationId === undefined
        ? undefined
        : validateNonBlankString(options.correlationId, '--correlation-id');
    const retryPolicy = validateRetryPolicy({
      retryCount: Number(options.retryCount),
      initialDelayMs: Number(options.retryDelayMs),
      backoff: Number(options.retryBackoff),
      jitter: Number(options.retryJitter),
    });
    const environment = loadEnvironment();
    const senderThreadId = options.fromThread?.trim() || environment.senderThreadId;
    if (senderThreadId === undefined) {
      throw new Error(
        'Sender thread id is unavailable; pass --from-thread or run inside Codex with CODEX_THREAD_ID',
      );
    }
    const store = new LocalStateStore(environment.statePath);
    const sourceEndpointId = options.fromEndpoint ?? environment.sourceEndpointId;
    const existingDelivery = await store.getDelivery(messageId);
    if (existingDelivery !== undefined) {
      const parsedTarget = parseSessionAddress(target);
      const explicitTargetEndpoint =
        options.socket === undefined
          ? undefined
          : await createEndpointCandidate(options.socket, 'explicit');
      const preflightRequest = normalizeDeliveryRequest({
        sender: {
          kind: 'codex-agent',
          threadId: senderThreadId,
          address: {
            scheme: 'codex-thread',
            endpointId: sourceEndpointId ?? existingDelivery.senderEndpointId,
            threadId: senderThreadId,
          },
          project: { name: options.fromProject ?? environment.defaultProjectName },
          ...(options.fromLabel === undefined ? {} : { label: options.fromLabel }),
        },
        target: {
          scheme: 'codex-thread',
          endpointId:
            parsedTarget?.endpointId ??
            explicitTargetEndpoint?.endpointId ??
            existingDelivery.targetEndpointId,
          threadId: parsedTarget?.threadId ?? target,
        },
        text: validatedMessage,
        ttlMs,
        ...(correlationId === undefined ? {} : { correlationId }),
      });
      assertMatchingDeliveryRequestDigest(
        existingDelivery.requestDigest,
        deliveryRequestDigest(preflightRequest),
      );
    }
    const sourceAddress = await resolveSource({
      sourceThreadId: senderThreadId,
      ...(sourceEndpointId === undefined ? {} : { sourceEndpointId }),
      allowEndpointInference: options.fromThread === undefined,
      environment,
      store,
      ...(options.socket === undefined ? {} : { explicitSocketPath: options.socket }),
    });
    const resolvedTarget = await resolveTarget({
      address: target,
      environment,
      store,
      ...(options.socket === undefined ? {} : { explicitSocketPath: options.socket }),
    });
    const senderIdentity = {
      kind: 'codex-agent' as const,
      threadId: senderThreadId,
      address: sourceAddress,
      project: { name: options.fromProject ?? environment.defaultProjectName },
      ...(options.fromLabel === undefined ? {} : { label: options.fromLabel }),
    };
    let endpointRegistration: EndpointRegistrationStatus | undefined;
    const result = await deliverReliably({
      store,
      sender: senderIdentity,
      target: {
        scheme: 'codex-thread',
        endpointId: resolvedTarget.endpoint.endpointId,
        threadId: resolvedTarget.threadId,
      },
      text: validatedMessage,
      ttlMs,
      messageId,
      ...(correlationId === undefined ? {} : { correlationId }),
      retryUnknown: options.retryUnknown ?? false,
      retryPolicy,
      classifyDispatchError: classifyAppServerDispatchError,
      dispatch: async (envelope) => {
        const client = new AppServerClient({
          socketPath: resolvedTarget.endpoint.socketPath,
          requestTimeoutMs: environment.requestTimeoutMs,
        });
        await client.connect();
        try {
          if (options.socket !== undefined && endpointRegistration === undefined) {
            endpointRegistration = await registerEndpointIfCapacity(store, resolvedTarget.endpoint);
          }
          return await dispatchSerializedMessage(
            client,
            resolvedTarget.threadId,
            serializeEnvelopeV2(envelope),
          );
        } finally {
          await client.close();
        }
      },
    });
    const output = {
      ...result,
      sender: senderIdentity,
      replyTo: sourceAddress,
      target: {
        scheme: 'codex-thread' as const,
        endpointId: resolvedTarget.endpoint.endpointId,
        threadId: resolvedTarget.threadId,
      },
      ...(endpointRegistration === undefined ? {} : { endpointRegistration }),
    };
    printValue(
      output,
      options,
      `Message ${output.messageId} ${output.status} after attempt ${output.attempt}.${
        endpointRegistration === 'registry-full'
          ? ' Endpoint was not persisted because the registry is full.'
          : ''
      }`,
    );
    if (result.status !== 'delivered') {
      process.exitCode = 1;
    }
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
