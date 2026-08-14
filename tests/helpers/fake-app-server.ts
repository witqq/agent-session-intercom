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
}

export async function startFakeAppServer(options: FakeAppServerOptions): Promise<FakeAppServer> {
  const directory = await mkdtemp(join(tmpdir(), 'agent-session-intercom-'));
  const socketPath = join(directory, 'app-server.sock');
  const httpServer = createServer();
  const webSocketServer = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const requests: RecordedRequest[] = [];
  let threadListCallCount = 0;

  httpServer.on('upgrade', (request, socket, head) => {
    webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      webSocketServer.emit('connection', webSocket, request);
    });
  });

  webSocketServer.on('connection', (socket, upgradeRequest) => {
    socket.on('message', (data) => {
      const request = requestSchema.parse(JSON.parse(data.toString()));
      requests.push(request);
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
      const result = responseFor(request, options, threadListCallCount);
      socket.send(JSON.stringify({ id: request.id, result }));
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
  switch (request.method) {
    case 'initialize':
      return { userAgent: 'fake-app-server' };
    case 'thread/list':
      return {
        data: [
          {
            ...threadFixture(options.threadStatus, false, options.includeActiveTurn),
            id: `thread-target-${threadListCallCount}`,
          },
        ],
        nextCursor:
          threadListCallCount < (options.threadPageCount ?? 1)
            ? `cursor-${threadListCallCount}`
            : null,
      };
    case 'thread/read':
      return { thread: threadFixture(options.threadStatus, true, options.includeActiveTurn) };
    case 'thread/resume':
      return { thread: threadFixture('idle', true, options.includeActiveTurn) };
    case 'turn/start':
      return { turn: { id: 'turn-new', status: 'inProgress' } };
    case 'turn/steer':
      return { turnId: 'turn-active' };
    default:
      throw new Error(`Unexpected fake app-server method: ${request.method}`);
  }
}

function threadFixture(
  status: FakeAppServerOptions['threadStatus'],
  includeTurns: boolean,
  includeActiveTurnOption: boolean | undefined,
): Record<string, unknown> {
  const includeActiveTurn = includeActiveTurnOption ?? true;
  return {
    id: 'thread-target',
    name: 'Target agent',
    cwd: '/workspace/target-project',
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
