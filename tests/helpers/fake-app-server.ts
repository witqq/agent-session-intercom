import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { z } from 'zod';

const requestSchema = z.object({
  id: z.number().optional(),
  method: z.string(),
  params: z.unknown().optional(),
});

export type RecordedRequest = z.infer<typeof requestSchema>;

type ScriptedResponse =
  'success' | 'drop' | { readonly errorCode: number } | { readonly result: unknown };

export interface FakeAppServer {
  readonly socketPath: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

export interface FakeAppServerOptions {
  readonly threadStatus: 'active' | 'idle' | 'notLoaded' | 'systemError';
  readonly includeActiveTurn?: boolean;
  readonly threadPageCount?: number;
  readonly protocolErrorMethod?: string;
  readonly invalidResultMethod?: string;
  readonly responseDelayMs?: number;
  readonly threadId?: string;
  readonly parentThreadId?: string;
  readonly threadListPages?: readonly (readonly string[])[];
  readonly loadedIds?: readonly string[];
  readonly threadName?: string;
  readonly threadCwd?: string;
  readonly initializeGate?: Promise<void>;
  readonly responseGates?: Readonly<Record<string, Promise<void>>>;
  readonly onRequest?: (request: RecordedRequest) => void;
  readonly onConnectionChange?: (change: 1 | -1) => void;
  readonly additionalThreadIds?: readonly string[];
  readonly scriptedResponses?: Readonly<Record<string, readonly ScriptedResponse[]>>;
}

export async function startFakeAppServer(options: FakeAppServerOptions): Promise<FakeAppServer> {
  const directory = await mkdtemp(join(tmpdir(), 'agent-session-intercom-'));
  const socketPath = join(directory, 'app-server.sock');
  const httpServer = createServer();
  const webSocketServer = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const requests: RecordedRequest[] = [];
  let threadListCallCount = 0;
  const methodCallCounts = new Map<string, number>();

  httpServer.on('upgrade', (request, socket, head) => {
    webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      webSocketServer.emit('connection', webSocket, request);
    });
  });

  webSocketServer.on('connection', (socket, upgradeRequest) => {
    options.onConnectionChange?.(1);
    socket.once('close', () => options.onConnectionChange?.(-1));
    socket.on('message', async (data) => {
      const request = requestSchema.parse(JSON.parse(data.toString()));
      requests.push(request);
      options.onRequest?.(request);
      if (request.id === undefined) {
        return;
      }
      if (request.method === options.protocolErrorMethod) {
        upgradeRequest.socket.write(Buffer.from([0x83, 0x00]));
        return;
      }
      if (request.method === 'thread/list') {
        threadListCallCount += 1;
      }
      const methodCallCount = methodCallCounts.get(request.method) ?? 0;
      methodCallCounts.set(request.method, methodCallCount + 1);
      if (request.method === 'initialize' && options.initializeGate !== undefined) {
        await options.initializeGate;
      }
      const responseGate = options.responseGates?.[request.method];
      if (responseGate !== undefined) {
        await responseGate;
      }
      const behavior = options.scriptedResponses?.[request.method]?.[methodCallCount] ?? 'success';
      if (behavior === 'drop') {
        socket.terminate();
        return;
      }
      const response =
        behavior === 'success'
          ? { result: responseFor(request, options, threadListCallCount) }
          : 'errorCode' in behavior
            ? { error: { code: behavior.errorCode, message: 'fake error' } }
            : behavior;
      const sendResponse = (): void => {
        if (socket.readyState === 1) {
          socket.send(JSON.stringify({ id: request.id, ...response }));
        }
      };
      if (options.responseDelayMs === undefined) {
        sendResponse();
      } else {
        setTimeout(sendResponse, options.responseDelayMs).unref();
      }
    });
  });

  await listenOnSocket(httpServer, socketPath);

  return {
    socketPath,
    requests,
    async close(): Promise<void> {
      for (const client of webSocketServer.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve, reject) => {
        webSocketServer.close((webSocketError) => {
          if (webSocketError !== undefined) {
            reject(webSocketError);
            return;
          }
          resolve();
        });
      });
      await closeServer(httpServer);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function responseFor(
  request: RecordedRequest,
  options: FakeAppServerOptions,
  threadListCallCount: number,
): unknown {
  if (request.method === options.invalidResultMethod) {
    return { invalid: 'test-only malformed result' };
  }
  switch (request.method) {
    case 'initialize':
      return { userAgent: 'fake-app-server' };
    case 'thread/loaded/list':
      return { data: options.loadedIds ?? [], nextCursor: null };
    case 'thread/list':
      if (options.threadListPages !== undefined) {
        return configuredThreadListPage(request, options);
      }
      return {
        data: [
          {
            ...threadFixture(options, false),
            id:
              options.threadId === undefined
                ? `thread-target-${threadListCallCount}`
                : `${options.threadId}-${threadListCallCount}`,
          },
          ...(options.additionalThreadIds ?? []).map((id) => ({
            ...threadFixture(options, false),
            id,
          })),
        ],
        nextCursor:
          threadListCallCount < (options.threadPageCount ?? 1)
            ? `cursor-${threadListCallCount}`
            : null,
      };
    case 'thread/read': {
      const params = request.params as { includeTurns?: boolean } | undefined;
      return { thread: threadFixture(options, params?.includeTurns === true) };
    }
    case 'thread/turns/list':
      return { data: threadFixture(options, true).turns ?? [], nextCursor: null };
    case 'thread/resume':
      return { thread: threadFixture({ ...options, threadStatus: 'idle' }, true) };
    case 'turn/start':
      return { turn: { id: 'turn-new', status: 'inProgress' } };
    case 'turn/steer':
      return { turnId: 'turn-active' };
    default:
      throw new Error(`Unexpected fake app-server method: ${request.method}`);
  }
}

function configuredThreadListPage(
  request: RecordedRequest,
  options: FakeAppServerOptions,
): unknown {
  const params = request.params as { readonly cursor?: unknown } | undefined;
  const cursor = params?.cursor;
  const pageIndex =
    cursor === null || cursor === undefined
      ? 0
      : typeof cursor === 'string' && /^cursor-\d+$/.test(cursor)
        ? Number(cursor.slice('cursor-'.length))
        : -1;
  const pages = options.threadListPages ?? [];
  const ids = pageIndex < 0 ? undefined : pages[pageIndex];
  if (ids === undefined) {
    throw new Error(`Unexpected fake thread/list cursor: ${String(cursor)}`);
  }
  return {
    data: [
      ...ids.map((id) => ({ ...threadFixture(options, false), id })),
      ...(pageIndex === 0 ? (options.additionalThreadIds ?? []) : []).map((id) => ({
        ...threadFixture(options, false),
        id,
      })),
    ],
    nextCursor: pageIndex + 1 < pages.length ? `cursor-${pageIndex + 1}` : null,
  };
}

function threadFixture(
  options: FakeAppServerOptions,
  includeTurns: boolean,
): Record<string, unknown> {
  const includeActiveTurn = options.includeActiveTurn ?? true;
  const status = options.threadStatus;
  return {
    id: options.threadId ?? 'thread-target',
    parentThreadId: options.parentThreadId ?? null,
    name: options.threadName ?? 'Target agent',
    cwd: options.threadCwd ?? '/workspace/target-project',
    updatedAt: 1_786_000_000,
    status: { type: status },
    ...(includeTurns && status === 'active' && includeActiveTurn
      ? { turns: [{ id: 'turn-active', status: 'inProgress' }] }
      : {}),
  };
}

function listenOnSocket(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}
