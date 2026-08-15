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

export type ThreadMembershipResult =
  | { readonly status: 'found'; readonly thread: CodexThread }
  | { readonly status: 'absent' }
  | { readonly status: 'indeterminate' };

export type ThreadCatalogScanResult =
  | { readonly status: 'complete'; readonly threads: readonly CodexThread[] }
  | { readonly status: 'indeterminate'; readonly threads: readonly CodexThread[] };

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
const THREAD_SCAN_PAGE_LIMIT = 100;
const THREAD_SCAN_PAGE_SIZE = 100;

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

export async function scanThreadCatalog(client: AppServerClient): Promise<ThreadCatalogScanResult> {
  const threads: CodexThread[] = [];
  let cursor: string | null = null;
  const observedCursors = new Set<string>();

  for (let page = 0; page < THREAD_SCAN_PAGE_LIMIT; page += 1) {
    let response: unknown;
    try {
      response = await client.request(
        'thread/list',
        buildThreadListParams({}, cursor, THREAD_SCAN_PAGE_SIZE),
      );
    } catch {
      return { status: 'indeterminate', threads };
    }
    const parsedResult = threadListResultSchema.safeParse(response);
    if (!parsedResult.success) {
      return { status: 'indeterminate', threads };
    }
    const result = parsedResult.data;
    if (result.data.length > THREAD_SCAN_PAGE_SIZE) {
      return { status: 'indeterminate', threads };
    }
    threads.push(...result.data);
    if (result.nextCursor === null) {
      return { status: 'complete', threads };
    }
    if (observedCursors.has(result.nextCursor)) {
      return { status: 'indeterminate', threads };
    }
    observedCursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }

  return { status: 'indeterminate', threads };
}

export async function findThreadById(
  client: AppServerClient,
  threadId: string,
): Promise<ThreadMembershipResult> {
  const validatedThreadId = validateThreadId(threadId);
  let cursor: string | null = null;
  const observedCursors = new Set<string>();

  for (let page = 0; page < THREAD_SCAN_PAGE_LIMIT; page += 1) {
    const result = threadListResultSchema.parse(
      await client.request('thread/list', buildThreadListParams({}, cursor, THREAD_SCAN_PAGE_SIZE)),
    );
    const thread = result.data.find((candidate) => candidate.id === validatedThreadId);
    if (thread !== undefined) {
      return { status: 'found', thread };
    }
    if (result.nextCursor === null) {
      return { status: 'absent' };
    }
    if (observedCursors.has(result.nextCursor)) {
      return { status: 'indeterminate' };
    }
    observedCursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }

  return { status: 'indeterminate' };
}
