import type { AppServerClient } from './client.js';
import { validateThreadId } from '../domain/primitives.js';
import { type CodexThread, threadListResultSchema, threadReadResultSchema } from './schemas.js';

export interface ListThreadsOptions {
  readonly cwd?: string;
  readonly searchTerm?: string;
  readonly limit?: number;
}

export interface ThreadListParams {
  readonly cursor: string | null;
  readonly limit: number;
  readonly sortKey: 'recency_at';
  readonly sortDirection: 'desc';
  readonly sourceKinds: readonly string[];
  readonly cwd?: string;
  readonly searchTerm?: string;
}

const ADDRESSABLE_SOURCE_KINDS = [
  'cli',
  'vscode',
  'exec',
  'appServer',
  'subAgent',
  'subAgentReview',
  'subAgentCompact',
  'subAgentThreadSpawn',
  'subAgentOther',
  'unknown',
] as const;

export const MAX_THREAD_LIST_LIMIT = 500;

export function validateThreadListLimit(limit: number, label = 'Thread list limit'): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_THREAD_LIST_LIMIT) {
    throw new Error(`${label} must be an integer between 1 and ${MAX_THREAD_LIST_LIMIT}`);
  }
  return limit;
}

export function buildThreadListParams(
  options: ListThreadsOptions,
  cursor: string | null,
  limit: number,
): ThreadListParams {
  return {
    cursor,
    limit,
    sortKey: 'recency_at',
    sortDirection: 'desc',
    sourceKinds: ADDRESSABLE_SOURCE_KINDS,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.searchTerm === undefined ? {} : { searchTerm: options.searchTerm }),
  };
}

export async function listThreads(
  client: AppServerClient,
  options: ListThreadsOptions = {},
): Promise<CodexThread[]> {
  const requestedLimit = validateThreadListLimit(options.limit ?? 50);
  const threads: CodexThread[] = [];
  let cursor: string | null = null;

  do {
    const remaining = requestedLimit - threads.length;
    const result = threadListResultSchema.parse(
      await client.request(
        'thread/list',
        buildThreadListParams(options, cursor, Math.min(remaining, 100)),
      ),
    );
    threads.push(...result.data.slice(0, remaining));
    cursor = result.nextCursor;
  } while (cursor !== null && threads.length < requestedLimit);

  return threads;
}

export async function readThread(client: AppServerClient, threadId: string): Promise<CodexThread> {
  const validatedThreadId = validateThreadId(threadId);
  const result = threadReadResultSchema.parse(
    await client.request('thread/read', { threadId: validatedThreadId, includeTurns: true }),
  );
  return result.thread;
}
