import type { AppServerClient } from './client.js';
import { validateThreadId } from '../domain/primitives.js';
import {
  type CodexThread,
  latestTurnResultSchema,
  loadedThreadsSchema,
  threadListResultSchema,
  threadReadResultSchema,
} from './schemas.js';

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
  readonly useStateDbOnly: true;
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
    useStateDbOnly: true,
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
  const cursors = new Set<string>();
  for (let page = 0; page < THREAD_SCAN_PAGE_LIMIT; page += 1) {
    const remaining = requestedLimit - threads.length;
    const result = threadListResultSchema.parse(
      await client.request(
        'thread/list',
        buildThreadListParams(options, cursor, Math.min(remaining, 100)),
      ),
    );
    threads.push(...result.data.slice(0, remaining));
    cursor = result.nextCursor;
    if (cursor === null || threads.length >= requestedLimit) return threads;
    if (cursors.has(cursor)) break;
    cursors.add(cursor);
  }
  throw new Error('Cannot complete bounded thread listing');
}

export async function readThread(client: AppServerClient, threadId: string): Promise<CodexThread> {
  const validatedThreadId = validateThreadId(threadId);
  const result = threadReadResultSchema.parse(
    await client.request('thread/read', { threadId: validatedThreadId, includeTurns: true }),
  );
  return result.thread;
}

async function readMetadata(client: AppServerClient, threadId: string) {
  const { thread } = threadReadResultSchema.parse(
    await client.request('thread/read', { threadId, includeTurns: false }),
  );
  if (thread.id !== threadId) {
    throw new Error('App-server returned a different target thread');
  }
  return thread;
}

export async function readThreadStatus(client: AppServerClient, threadId: string) {
  return (await readMetadata(client, threadId)).status.type;
}

// Running subagents and ephemeral threads can be absent from the persisted catalog.
async function loadedThreadIds(client: AppServerClient): Promise<Set<string>> {
  const ids = new Set<string>();
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < THREAD_SCAN_PAGE_LIMIT; page += 1) {
    const response = loadedThreadsSchema.parse(
      await client.request('thread/loaded/list', { cursor, limit: THREAD_SCAN_PAGE_SIZE }),
    );
    if (response.data.length > THREAD_SCAN_PAGE_SIZE) break;
    for (const id of response.data) ids.add(id);
    cursor = response.nextCursor;
    if (cursor === null) return ids;
    if (seen.has(cursor)) break;
    seen.add(cursor);
  }
  throw new Error('Cannot establish complete loaded session membership');
}

export async function includeLoadedThreads(
  client: AppServerClient,
  indexed: readonly CodexThread[],
  options: ListThreadsOptions = {},
): Promise<CodexThread[]> {
  const loaded = await loadedThreadIds(client);
  const byId = new Map(indexed.map((thread) => [thread.id, thread]));
  const current: CodexThread[] = [];
  for (const id of loaded) {
    const thread = byId.get(id) ?? (await readMetadata(client, id));
    byId.delete(id);
    if (options.cwd !== undefined && thread.cwd !== options.cwd) continue;
    if (
      options.searchTerm !== undefined &&
      !thread.name?.toLowerCase().includes(options.searchTerm.toLowerCase())
    ) {
      continue;
    }
    current.push(thread);
  }
  current.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return [...current, ...byId.values()].slice(0, options.limit);
}

export async function readActiveTurnId(client: AppServerClient, threadId: string): Promise<string> {
  const { data } = latestTurnResultSchema.parse(
    await client.request('thread/turns/list', {
      threadId,
      limit: 1,
      sortDirection: 'desc',
      itemsView: 'summary',
    }),
  );
  const [turn] = data;
  if (turn.status !== 'inProgress') {
    throw new Error('Target thread is active but has no in-progress turn id');
  }
  return turn.id;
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
  includeLoaded = false,
): Promise<ThreadMembershipResult> {
  const validatedThreadId = validateThreadId(threadId);
  let cursor: string | null = null;
  const observedCursors = new Set<string>();

  for (let page = 0; page < THREAD_SCAN_PAGE_LIMIT; page += 1) {
    const result = threadListResultSchema.parse(
      await client.request('thread/list', buildThreadListParams({}, cursor, THREAD_SCAN_PAGE_SIZE)),
    );
    if (result.data.length > THREAD_SCAN_PAGE_SIZE) return { status: 'indeterminate' };
    const thread = result.data.find((candidate) => candidate.id === validatedThreadId);
    if (thread !== undefined) {
      return { status: 'found', thread };
    }
    if (result.nextCursor === null) {
      if (includeLoaded && (await loadedThreadIds(client)).has(validatedThreadId)) {
        return { status: 'found', thread: await readMetadata(client, validatedThreadId) };
      }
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
