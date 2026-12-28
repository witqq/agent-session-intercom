#!/usr/bin/env node

import { Command, CommanderError, Option } from 'commander';
import { AppServerClient } from './app-server/client.js';
import { classifyAppServerDispatchError } from './app-server/delivery-errors.js';
import { validateThreadListLimit } from './app-server/threads.js';
import { loadEnvironment, type EnvironmentConfig } from './config/environment.js';
import {
  buildPeerSummaries,
  contactObservation,
  contactObservations,
} from './core/address-book.js';
import {
  collectEndpointCandidates,
  discoverCompleteSessions,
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
import { prepareReplyDelivery } from './core/reply-message.js';
import { resolveSourceSession, type SourceSession } from './core/resolve-source.js';
import { createPairedDispatcher, dispatchSerializedMessage } from './core/send-message.js';
import {
  inspectThreadMembership,
  lookupTargetAddress,
  resolveEndpointById,
  resolveTarget,
} from './core/resolve-target.js';
import {
  assertUsableAlias,
  findPeers,
  normalizeContactAlias,
  type FindPeersResult,
} from './domain/contacts.js';
import {
  assertMatchingDeliveryRequestDigest,
  deliveryRequestDigest,
  MAX_TTL_MS,
  normalizeDeliveryRequest,
  validateMessageId,
  validateRetryPolicy,
} from './domain/delivery.js';
import { serializeEnvelopeV2, type IntercomEnvelopeV2 } from './domain/envelope.js';
import { findByReplyCode, isReplyCode } from './domain/reply-code.js';
import { formatPairedMessage } from './paired-message.js';
import {
  createEndpointCandidate,
  type EndpointCandidate,
  validateEndpointId,
} from './domain/endpoints.js';
import {
  nonBlankTextSchema,
  validateNonBlankString,
  validatePositiveSafeInteger,
} from './domain/primitives.js';
import { LocalStateStore } from './state/local-state.js';
import { PACKAGE_VERSION } from './version.js';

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

interface WhoOptions extends OutputOptions {
  readonly limit: string;
}

interface ContactAddOptions extends OutputOptions, ConnectionOptions {}

interface ReplyOptions extends SendOptions {}

type EndpointOutputOptions = OutputOptions;

async function originalDelivery(store: LocalStateStore, reference: string) {
  if (!isReplyCode(reference)) return store.getDelivery(validateMessageId(reference));
  const state = await store.read();
  return state.schemaVersion === 1 ? undefined : findByReplyCode(state.deliveries, reference);
}

function createDispatch(
  environment: EnvironmentConfig,
  endpoint: EndpointCandidate,
  source: SourceSession,
  projectOverride: string | undefined,
  onConnected?: () => Promise<void>,
) {
  const dispatch = environment.peerSocketPath
    ? createPairedDispatcher()
    : dispatchSerializedMessage;
  let text: string | undefined;
  return async (envelope: IntercomEnvelopeV2) => {
    text ??= source.sharesLedgerWith(endpoint.endpointId)
      ? await formatPairedMessage(envelope, source.cwd, projectOverride)
      : serializeEnvelopeV2(envelope);
    const client = new AppServerClient({
      socketPath: endpoint.socketPath,
      requestTimeoutMs: environment.requestTimeoutMs,
    });
    try {
      await client.connect();
      await onConnected?.();
      return await dispatch(client, envelope.target.threadId, text);
    } finally {
      await client.close();
    }
  };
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

const program = new Command()
  .name('agent-session-intercom')
  .description(
    'Use who --json to find a live address, send to endpointId:threadId, or reply by code or messageId',
  )
  .version(PACKAGE_VERSION)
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
        profile: endpoint.profile,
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
          parentThreadId: session.thread.parentThreadId,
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
  .description(
    'Send one message. CODEX_THREAD_ID identifies the sender and receives replies. Do not resend an unknown delivery.',
  )
  .argument('<target>', 'endpointId:threadId from who --json, contact alias or unique thread id')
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
      const parsedTarget = await lookupTargetAddress(target, store);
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
    const source = await resolveSourceSession({
      sourceThreadId: senderThreadId,
      ...(sourceEndpointId === undefined ? {} : { sourceEndpointId }),
      allowEndpointInference: options.fromThread === undefined,
      environment,
      store,
      ...(options.socket === undefined ? {} : { explicitSocketPath: options.socket }),
    });
    const sourceAddress = source.address;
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
      dispatch: createDispatch(
        environment,
        resolvedTarget.endpoint,
        source,
        options.fromProject,
        async () => {
          if (options.socket !== undefined && endpointRegistration === undefined) {
            endpointRegistration = await registerEndpointIfCapacity(store, resolvedTarget.endpoint);
          }
        },
      ),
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

program
  .command('who')
  .description(
    'Match endpointId to endpoints[].profile (current or peer). Check active or idle status. A null parentThreadId means a top-level session. Match your threadId to CODEX_THREAD_ID.',
  )
  .addOption(new Option('--limit <count>', 'maximum live sessions to return').default('500'))
  .option('--json', 'emit one JSON result')
  .option('--ndjson', 'emit a JSON line')
  .action(async (options: WhoOptions) => {
    assertOutputMode(options);
    const limit = validateThreadListLimit(Number(options.limit), '--limit');
    const environment = loadEnvironment();
    const store = new LocalStateStore(environment.statePath);
    const endpoints = await discoverSessions({
      candidates: await collectEndpointCandidates({ environment, store }),
      limit,
      requestTimeoutMs: environment.requestTimeoutMs,
      discoveryTimeoutMs: environment.discoveryTimeoutMs,
      concurrency: environment.discoveryConcurrency,
    });
    const available = endpoints.map((endpoint) =>
      environment.peerSocketPath
        ? {
            ...endpoint,
            sessions: endpoint.sessions.filter(({ thread }) =>
              ['active', 'idle'].includes(thread.status.type),
            ),
          }
        : endpoint,
    );
    await store.refreshContacts(contactObservations(available));
    const agents = buildPeerSummaries(available, await store.listContacts());
    const result = {
      type: 'agent-list',
      version: 1,
      endpoints: endpoints.map((endpoint) => ({
        endpointId: endpoint.endpointId,
        profile: endpoint.profile,
        status: endpoint.status,
        ...(endpoint.label === undefined ? {} : { label: endpoint.label }),
      })),
      agents,
    };
    const endpointLines = result.endpoints
      .filter((endpoint) => endpoint.profile || endpoint.status === 'unreachable')
      .map(
        (endpoint) =>
          `Endpoint ${endpoint.endpointId}\t${endpoint.status}${endpoint.profile ? `\t${endpoint.profile}` : ''}`,
      );
    const agentLines = agents.map(
      (agent) =>
        `${agent.alias ?? agent.address}\t${agent.live ? (agent.status ?? 'live') : 'known'}\t${agent.project ?? '-'}\t${agent.displayLabel ?? '-'}`,
    );
    printValue(result, options, [...endpointLines, ...agentLines].join('\n') || 'No agents found.');
  });

program
  .command('find')
  .description('Resolve one contact alias or safe agent metadata query')
  .argument('<query>', 'exact alias or safe project/title/thread search')
  .option('--json', 'emit one JSON result')
  .option('--ndjson', 'emit a JSON line')
  .action(async (query: string, options: OutputOptions) => {
    assertOutputMode(options);
    validateNonBlankString(query, 'Contact query');
    const environment = loadEnvironment();
    const store = new LocalStateStore(environment.statePath);
    const exactContact = await store.getContact(query);
    let result: FindPeersResult;
    if (exactContact !== undefined) {
      result = findPeers(query, buildPeerSummaries([], [exactContact]));
    } else {
      const endpoints = await discoverCompleteSessions({
        candidates: await collectEndpointCandidates({ environment, store }),
        requestTimeoutMs: environment.requestTimeoutMs,
        discoveryTimeoutMs: environment.discoveryTimeoutMs,
        concurrency: environment.discoveryConcurrency,
      });
      if (
        endpoints.some((endpoint) => endpoint.status === 'reachable' && endpoint.complete !== true)
      ) {
        throw new Error(
          'Cannot establish complete agent metadata search within the bounded scan; use an exact contact alias or endpoint-aware address',
        );
      }
      await store.refreshContacts(contactObservations(endpoints));
      result = findPeers(query, buildPeerSummaries(endpoints, await store.listContacts()));
    }
    const output = { type: 'agent-find', version: 1, ...result };
    printValue(
      output,
      options,
      result.kind === 'one'
        ? `${result.matches[0].alias ?? result.matches[0].address}\t${result.matches[0].address}`
        : result.kind === 'many'
          ? `Ambiguous: ${result.matches.map((match) => match.alias ?? match.address).join(', ')}`
          : 'No matching agent.',
    );
    if (result.kind !== 'one') {
      process.exitCode = 1;
    }
  });

const contactsCommand = program
  .command('contacts')
  .description('Manage stable local contact aliases');

contactsCommand
  .command('add')
  .description('Assign a stable alias to one live endpoint-aware session')
  .argument('<alias>', 'stable case-insensitive alias')
  .argument('<target>', 'thread id or endpoint-aware session address')
  .option('--socket <path>', 'existing Codex app-server Unix socket path')
  .option('--json', 'emit one JSON result')
  .option('--ndjson', 'emit a JSON line')
  .action(async (alias: string, target: string, options: ContactAddOptions) => {
    assertOutputMode(options);
    assertUsableAlias(normalizeContactAlias(alias));
    const environment = loadEnvironment();
    const store = new LocalStateStore(environment.statePath);
    const resolved = await resolveTarget({
      address: target,
      environment,
      store,
      ...(options.socket === undefined ? {} : { explicitSocketPath: options.socket }),
    });
    const [membership] = await inspectThreadMembership(
      [resolved.endpoint],
      resolved.threadId,
      environment,
    );
    if (membership?.status !== 'found') {
      throw new Error('Contact target is not a live session on the selected endpoint');
    }
    await store.addEndpoint(await toRegisteredEndpoint(resolved.endpoint));
    const contact = await store.addContact({
      alias,
      ...contactObservation(resolved.endpoint.endpointId, membership.thread),
    });
    const result = { type: 'contact-added', version: 1, contact };
    printValue(
      result,
      options,
      `Added ${contact.alias} as ${contact.endpointId}:${contact.threadId}.`,
    );
  });

contactsCommand
  .command('rename')
  .description('Rename a contact without rebinding its session')
  .argument('<alias>', 'existing alias')
  .argument('<new-alias>', 'new stable alias')
  .option('--json', 'emit one JSON result')
  .option('--ndjson', 'emit a JSON line')
  .action(async (alias: string, newAlias: string, options: OutputOptions) => {
    assertOutputMode(options);
    assertUsableAlias(normalizeContactAlias(newAlias));
    const environment = loadEnvironment();
    const contact = await new LocalStateStore(environment.statePath).renameContact(alias, newAlias);
    const result = { type: 'contact-renamed', version: 1, contact };
    printValue(result, options, `Renamed contact to ${contact.alias}.`);
  });

contactsCommand
  .command('remove')
  .description('Remove a contact alias')
  .argument('<alias>', 'existing alias')
  .option('--json', 'emit one JSON result')
  .option('--ndjson', 'emit a JSON line')
  .action(async (alias: string, options: OutputOptions) => {
    assertOutputMode(options);
    const normalizedAlias = normalizeContactAlias(alias);
    const environment = loadEnvironment();
    if (!(await new LocalStateStore(environment.statePath).removeContact(normalizedAlias))) {
      throw new Error('Contact alias was not found');
    }
    const result = { type: 'contact-removed', version: 1, alias: normalizedAlias };
    printValue(result, options, `Removed contact ${normalizedAlias}.`);
  });

program
  .command('reply')
  .description('Reply to the original sender of a recorded intercom delivery')
  .argument('<reference>', 'code after reply in the first [Intercom · …] line or full v2 messageId')
  .argument('<message>', 'reply text')
  .option('--from-thread <thread-id>', 'override sender thread id')
  .option('--from-endpoint <endpoint-id>', 'canonical sender app-server endpoint id')
  .option('--from-project <name>', 'sender project name')
  .option('--from-label <label>', 'human-readable sender label')
  .option('--message-id <uuid>', 'stable idempotency key for this reply')
  .addOption(new Option('--ttl-ms <milliseconds>', 'delivery lifetime').default('300000'))
  .addOption(new Option('--retry-count <count>', 'safe automatic retry count').default('2'))
  .addOption(new Option('--retry-delay-ms <milliseconds>', 'initial retry delay').default('250'))
  .addOption(new Option('--retry-backoff <factor>', 'retry backoff factor').default('2'))
  .addOption(new Option('--retry-jitter <ratio>', 'retry jitter from 0 through 1').default('0.2'))
  .option('--retry-unknown', 'explicitly authorize one retry of an unknown reply')
  .option('--json', 'emit one JSON result')
  .option('--ndjson', 'emit a JSON line')
  .action(async (reference: string, message: string, options: ReplyOptions) => {
    assertOutputMode(options);
    const validatedMessage = nonBlankTextSchema.parse(message);
    const messageId = validateMessageId(options.messageId);
    const ttlMs = validatePositiveSafeInteger(Number(options.ttlMs), '--ttl-ms');
    if (ttlMs > MAX_TTL_MS) {
      throw new Error(`--ttl-ms must not exceed ${MAX_TTL_MS}`);
    }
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
    const original = await originalDelivery(store, reference);
    if (original === undefined) {
      throw new Error('Original delivery record was not found');
    }
    const sourceEndpointId = options.fromEndpoint ?? environment.sourceEndpointId;
    const existingReply = await store.getDelivery(messageId);
    if (existingReply !== undefined) {
      const preflightRequest = normalizeDeliveryRequest({
        sender: {
          kind: 'codex-agent',
          threadId: senderThreadId,
          address: {
            scheme: 'codex-thread',
            endpointId: sourceEndpointId ?? existingReply.senderEndpointId,
            threadId: senderThreadId,
          },
          project: { name: options.fromProject ?? environment.defaultProjectName },
          ...(options.fromLabel === undefined ? {} : { label: options.fromLabel }),
        },
        target: {
          scheme: 'codex-thread',
          endpointId: original.senderEndpointId,
          threadId: original.senderThreadId,
        },
        text: validatedMessage,
        ttlMs,
        correlationId: original.messageId,
      });
      assertMatchingDeliveryRequestDigest(
        existingReply.requestDigest,
        deliveryRequestDigest(preflightRequest),
      );
    }
    const source = await resolveSourceSession({
      sourceThreadId: senderThreadId,
      ...(sourceEndpointId === undefined ? {} : { sourceEndpointId }),
      allowEndpointInference: options.fromThread === undefined,
      environment,
      store,
    });
    const sourceAddress = source.address;
    const sender = {
      kind: 'codex-agent' as const,
      threadId: senderThreadId,
      address: sourceAddress,
      project: { name: options.fromProject ?? environment.defaultProjectName },
      ...(options.fromLabel === undefined ? {} : { label: options.fromLabel }),
    };
    const reply = prepareReplyDelivery(original, sender);
    const targetEndpoint = await resolveEndpointById(reply.target.endpointId, {
      environment,
      store,
    });
    const result = await deliverReliably({
      store,
      sender: reply.sender,
      target: reply.target,
      text: validatedMessage,
      ttlMs,
      messageId,
      correlationId: reply.correlationId,
      retryUnknown: options.retryUnknown ?? false,
      retryPolicy,
      classifyDispatchError: classifyAppServerDispatchError,
      dispatch: createDispatch(environment, targetEndpoint, source, options.fromProject),
    });
    const output = {
      ...result,
      sender,
      replyTo: sourceAddress,
      target: reply.target,
      correlationId: reply.correlationId,
    };
    printValue(
      output,
      options,
      `Reply ${output.messageId} ${output.status} after attempt ${output.attempt}.`,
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
