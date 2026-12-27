import WebSocket, { type RawData } from 'ws';
import { z } from 'zod';
import { validateNonBlankString, validatePositiveSafeInteger } from '../domain/primitives.js';
import { PACKAGE_VERSION } from '../version.js';

interface PendingRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timeout: NodeJS.Timeout;
  dispatched: boolean;
}

export type AppServerRequestPhase = 'pre-dispatch' | 'post-dispatch' | 'response';

export class AppServerRequestError extends Error {
  public readonly method: string;
  public readonly phase: AppServerRequestPhase;
  public readonly code?: number;

  public constructor(
    method: string,
    phase: AppServerRequestPhase,
    options: { readonly code?: number; readonly message?: string } = {},
  ) {
    super(
      options.message ??
        (options.code === undefined
          ? `${method} failed during ${phase}`
          : `${method} failed with app-server error ${options.code}`),
    );
    this.name = 'AppServerRequestError';
    this.method = method;
    this.phase = phase;
    if (options.code !== undefined) {
      this.code = options.code;
    }
  }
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
    this.#clientVersion = validateNonBlankString(
      options.clientVersion ?? PACKAGE_VERSION,
      'clientVersion',
    );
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
        reject(
          new AppServerRequestError('initialize', 'pre-dispatch', {
            message: 'Codex app-server connection timed out',
          }),
        );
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
        reject(
          new AppServerRequestError('initialize', 'pre-dispatch', {
            message: safeTransportError('Cannot connect to Codex app-server Unix socket', error)
              .message,
          }),
        );
      };
      socket.once('open', onOpen);
      socket.once('error', onError);
    });

    try {
      await this.#request(
        'initialize',
        {
          clientInfo: {
            name: 'agent_session_intercom',
            title: 'Agent Session Intercom',
            version: this.#clientVersion,
          },
        },
        Math.min(this.#requestTimeoutMs, this.#connectTimeoutMs),
      );
      this.notify('initialized', {});
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  public request(method: string, params: unknown): Promise<unknown> {
    return this.#request(method, params, this.#requestTimeoutMs);
  }

  #request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const socket = this.#requireOpenSocket();
    const id = this.#nextRequestId;
    this.#nextRequestId += 1;

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new AppServerRequestError(method, pending.dispatched ? 'post-dispatch' : 'pre-dispatch'),
        );
      }, timeoutMs);
      timeout.unref();
      const pending: PendingRequest = { method, resolve, reject, timeout, dispatched: false };
      this.#pending.set(id, pending);
      socket.send(JSON.stringify({ method, id, params }), (error) => {
        if (!this.#pending.has(id)) {
          return;
        }
        if (error != null) {
          this.#pending.delete(id);
          clearTimeout(timeout);
          reject(new AppServerRequestError(method, 'pre-dispatch'));
          return;
        }
        pending.dispatched = true;
      });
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
        new AppServerRequestError(pending.method, 'response', {
          code: parsedResponse.data.error.code,
        }),
      );
      return;
    }
    pending.resolve(parsedResponse.data.result);
  }

  #rejectAll(error: Error): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(
        error instanceof AppServerRequestError
          ? error
          : new AppServerRequestError(
              pending.method,
              pending.dispatched ? 'post-dispatch' : 'pre-dispatch',
            ),
      );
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
