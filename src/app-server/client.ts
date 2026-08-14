import WebSocket, { type RawData } from 'ws';
import { z } from 'zod';
import { validateNonBlankString, validatePositiveSafeInteger } from '../domain/primitives.js';

interface PendingRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timeout: NodeJS.Timeout;
}

const rpcResponseSchema = z.object({
  id: z.union([z.number(), z.string()]),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
    })
    .optional(),
});

export interface AppServerClientOptions {
  readonly socketPath: string;
  readonly requestTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly clientVersion?: string;
}

export class AppServerClient {
  readonly #socketPath: string;
  readonly #requestTimeoutMs: number;
  readonly #connectTimeoutMs: number;
  readonly #clientVersion: string;
  readonly #pending = new Map<number, PendingRequest>();
  #socket: WebSocket | undefined;
  #nextRequestId = 1;

  public constructor(options: AppServerClientOptions) {
    this.#socketPath = validateNonBlankString(options.socketPath, 'socketPath');
    this.#requestTimeoutMs = validatePositiveSafeInteger(
      options.requestTimeoutMs ?? 20_000,
      'requestTimeoutMs',
    );
    this.#connectTimeoutMs = validatePositiveSafeInteger(
      options.connectTimeoutMs ?? this.#requestTimeoutMs,
      'connectTimeoutMs',
    );
    this.#clientVersion = validateNonBlankString(options.clientVersion ?? '0.1.0', 'clientVersion');
  }

  public async connect(): Promise<void> {
    if (this.#socket !== undefined) {
      throw new Error('App-server client is already connected');
    }

    const socket = new WebSocket(`ws+unix://${this.#socketPath}:/rpc`, {
      perMessageDeflate: false,
    });
    this.#socket = socket;
    socket.on('message', (data) => this.#handleMessage(data));
    socket.on('close', () => this.#rejectAll(new Error('Codex app-server connection closed')));
    socket.on('error', (error) => this.#handleSocketError(socket, error));

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        socket.off('open', onOpen);
        socket.off('error', onError);
        if (this.#socket === socket) {
          this.#socket = undefined;
        }
        socket.terminate();
        reject(new Error('Codex app-server connection timed out'));
      }, this.#connectTimeoutMs);
      timeout.unref();
      const onOpen = (): void => {
        clearTimeout(timeout);
        socket.off('error', onError);
        resolve();
      };
      const onError = (error: Error): void => {
        clearTimeout(timeout);
        socket.off('open', onOpen);
        reject(safeTransportError('Cannot connect to Codex app-server Unix socket', error));
      };
      socket.once('open', onOpen);
      socket.once('error', onError);
    });

    await this.request('initialize', {
      clientInfo: {
        name: 'agent_session_intercom',
        title: 'Agent Session Intercom',
        version: this.#clientVersion,
      },
    });
    this.notify('initialized', {});
  }

  public request(method: string, params: unknown): Promise<unknown> {
    const socket = this.#requireOpenSocket();
    const id = this.#nextRequestId;
    this.#nextRequestId += 1;

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method} timed out after ${this.#requestTimeoutMs}ms`));
      }, this.#requestTimeoutMs);
      timeout.unref();
      this.#pending.set(id, { method, resolve, reject, timeout });
      socket.send(JSON.stringify({ method, id, params }));
    });
  }

  public notify(method: string, params: unknown): void {
    this.#requireOpenSocket().send(JSON.stringify({ method, params }));
  }

  public async close(): Promise<void> {
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket === undefined || socket.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      socket.once('close', resolve);
      socket.close();
    });
  }

  #requireOpenSocket(): WebSocket {
    if (this.#socket?.readyState !== WebSocket.OPEN) {
      throw new Error('Codex app-server connection is not open');
    }
    return this.#socket;
  }

  #handleMessage(data: RawData): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(data.toString());
    } catch {
      this.#rejectAll(new Error('Codex app-server returned invalid JSON'));
      return;
    }

    const parsedResponse = rpcResponseSchema.safeParse(parsedJson);
    if (!parsedResponse.success) {
      return;
    }
    const numericId =
      typeof parsedResponse.data.id === 'number'
        ? parsedResponse.data.id
        : Number.parseInt(parsedResponse.data.id, 10);
    const pending = this.#pending.get(numericId);
    if (pending === undefined) {
      return;
    }
    this.#pending.delete(numericId);
    clearTimeout(pending.timeout);

    if (parsedResponse.data.error !== undefined) {
      pending.reject(
        new Error(
          `${pending.method} failed with app-server error ${parsedResponse.data.error.code}`,
        ),
      );
      return;
    }
    pending.resolve(parsedResponse.data.result);
  }

  #rejectAll(error: Error): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.#pending.clear();
  }

  #handleSocketError(socket: WebSocket, error: Error): void {
    if (this.#socket === socket) {
      this.#socket = undefined;
    }
    this.#rejectAll(safeTransportError('Codex app-server transport error', error));
    if (socket.readyState !== WebSocket.CLOSED) {
      socket.terminate();
    }
  }
}

function safeTransportError(message: string, error: Error): Error {
  const code = (error as NodeJS.ErrnoException).code;
  return new Error(typeof code === 'string' ? `${message} (${code})` : message);
}
