#!/usr/bin/env node

import { basename } from 'node:path';
import { Command, CommanderError, Option } from 'commander';
import { AppServerClient } from './app-server/client.js';
import { listThreads, validateThreadListLimit } from './app-server/threads.js';
import { loadEnvironment } from './config/environment.js';
import { sendMessage } from './core/send-message.js';
import { validateThreadId } from './domain/primitives.js';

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
  operation: (client: AppServerClient) => Promise<T>,
): Promise<T> {
  const environment = loadEnvironment();
  const client = new AppServerClient({
    socketPath: options.socket ?? environment.socketPath,
    requestTimeoutMs: environment.requestTimeoutMs,
  });
  await client.connect();
  try {
    return await operation(client);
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
    const threads = await withClient(options, (client) =>
      listThreads(client, {
        limit,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.search === undefined ? {} : { searchTerm: options.search }),
      }),
    );
    const result = {
      type: 'session-list',
      version: 1,
      sessions: threads.map((thread) => ({
        threadId: thread.id,
        name: thread.name ?? null,
        project: thread.cwd === null || thread.cwd === undefined ? null : basename(thread.cwd),
        status: thread.status.type,
        updatedAt: thread.updatedAt ?? null,
      })),
    };
    const human = result.sessions
      .map(
        (session) =>
          `${session.threadId}\t${session.status}\t${session.project ?? '-'}\t${session.name ?? '-'}`,
      )
      .join('\n');
    printValue(result, options, human || 'No sessions found.');
  });

program
  .command('send')
  .description('Send one addressed message to a Codex session')
  .argument('<thread-id>', 'target Codex thread id')
  .argument('<message>', 'message text')
  .option('--from-thread <thread-id>', 'override sender thread id and reply address')
  .option('--from-project <name>', 'sender project name')
  .option('--from-label <label>', 'human-readable sender label')
  .option('--socket <path>', 'existing Codex app-server Unix socket path')
  .option('--json', 'emit one JSON result')
  .option('--ndjson', 'emit a JSON line')
  .action(async (threadId: string, message: string, options: SendOptions) => {
    assertOutputMode(options);
    const targetThreadId = validateThreadId(threadId, 'Target thread id');
    const environment = loadEnvironment();
    const senderThreadId = options.fromThread?.trim() || environment.senderThreadId;
    if (senderThreadId === undefined) {
      throw new Error(
        'Sender thread id is unavailable; pass --from-thread or run inside Codex with CODEX_THREAD_ID',
      );
    }
    const result = await withClient(options, (client) =>
      sendMessage(client, {
        targetThreadId,
        text: message,
        sender: {
          kind: 'codex-agent',
          threadId: senderThreadId,
          project: { name: options.fromProject ?? environment.defaultProjectName },
          ...(options.fromLabel === undefined ? {} : { label: options.fromLabel }),
        },
      }),
    );
    const output = {
      type: 'message-accepted',
      version: 1,
      messageId: result.envelope.messageId,
      targetThreadId: result.targetThreadId,
      turnId: result.turnId,
      acceptedBy: result.acceptedBy,
      replyTo: result.envelope.replyTo,
      sender: result.envelope.sender,
    };
    printValue(
      output,
      options,
      `Message ${output.messageId} accepted by ${output.acceptedBy} for ${output.targetThreadId}.`,
    );
  });

program.parseAsync().catch((error: unknown) => {
  if (error instanceof CommanderError && error.exitCode === 0) {
    return;
  }
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = rawMessage.startsWith('error: ')
    ? rawMessage.slice('error: '.length)
    : rawMessage;
  process.stderr.write(`${JSON.stringify({ type: 'error', version: 1, message })}\n`);
  process.exitCode = 1;
});
