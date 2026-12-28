import { ZodError } from 'zod';
import { AppServerRequestError, type AppServerClient } from '../app-server/client.js';
import { turnStartResultSchema, turnSteerResultSchema } from '../app-server/schemas.js';
import { readActiveTurnId, readThread, readThreadStatus } from '../app-server/threads.js';
import {
  createEnvelope,
  serializeEnvelope,
  type AgentIdentity,
  type IntercomEnvelope,
} from '../domain/envelope.js';
import {
  nonBlankTextSchema,
  validateNonBlankString,
  validateThreadId,
} from '../domain/primitives.js';

export interface SendMessageInput {
  readonly targetThreadId: string;
  readonly text: string;
  readonly sender: AgentIdentity;
}

export interface SendMessageResult {
  readonly acceptedBy: 'turn/start' | 'turn/steer';
  readonly targetThreadId: string;
  readonly turnId: string;
  readonly envelope: IntercomEnvelope;
}

export interface AppServerAcceptance {
  readonly acceptedBy: 'turn/start' | 'turn/steer';
  readonly targetThreadId: string;
  readonly turnId: string;
}

export async function sendMessage(
  client: AppServerClient,
  input: SendMessageInput,
): Promise<SendMessageResult> {
  const targetThreadId = validateThreadId(input.targetThreadId, 'Target thread id');
  const envelope = createEnvelope({ text: input.text, sender: input.sender });
  const result = await dispatchSerializedMessage(
    client,
    targetThreadId,
    serializeEnvelope(envelope),
  );
  return { ...result, envelope };
}

export async function dispatchSerializedMessage(
  client: AppServerClient,
  targetThreadIdInput: string,
  serializedEnvelope: string,
): Promise<AppServerAcceptance> {
  const targetThreadId = validateThreadId(targetThreadIdInput, 'Target thread id');
  const validatedEnvelope = validateNonBlankString(serializedEnvelope, 'Serialized envelope');
  const thread = await readTargetThread(client, targetThreadId);

  if (thread.status.type === 'active') {
    const activeTurn = [...(thread.turns ?? [])]
      .reverse()
      .find((turn) => turn.status === 'inProgress');
    if (activeTurn === undefined) {
      throw new Error('Target thread is active but has no in-progress turn id');
    }
    return dispatchTurn(client, targetThreadId, validatedEnvelope, activeTurn.id);
  }

  if (thread.status.type === 'systemError') {
    throw new Error('Target thread is in systemError state');
  }

  if (thread.status.type === 'notLoaded') {
    await client.request('thread/resume', { threadId: targetThreadId });
  }
  return dispatchTurn(client, targetThreadId, validatedEnvelope);
}

/** Create once per logical delivery so an overload retry cannot switch to a different turn. */
export function createPairedDispatcher(): typeof dispatchSerializedMessage {
  let target: { threadId: string; status: 'active' | 'idle' } | undefined;
  let expectedTurnId: string | undefined;

  return async (client, targetThreadIdInput, serializedEnvelope) => {
    const threadId = validateThreadId(targetThreadIdInput, 'Target thread id');
    const text = nonBlankTextSchema.parse(serializedEnvelope);
    const status = await readThreadStatus(client, threadId);
    if (status !== 'active' && status !== 'idle') {
      throw new Error(`Target thread is in ${status} state`);
    }
    target ??= { threadId, status };
    if (threadId !== target.threadId || status !== target.status) {
      throw new Error('Target thread or activity changed during delivery');
    }
    if (status === 'active') {
      const turnId = await readActiveTurnId(client, threadId);
      expectedTurnId ??= turnId;
      if (turnId !== expectedTurnId) {
        throw new Error('Active turn changed during delivery');
      }
    }
    return dispatchTurn(client, threadId, text, expectedTurnId);
  };
}

async function dispatchTurn(
  client: AppServerClient,
  targetThreadId: string,
  text: string,
  expectedTurnId?: string,
): Promise<AppServerAcceptance> {
  const appServerInput = [{ type: 'text', text }];
  if (expectedTurnId !== undefined) {
    const result = parseTurnResponse(
      'turn/steer',
      turnSteerResultSchema,
      await client.request('turn/steer', {
        threadId: targetThreadId,
        expectedTurnId,
        input: appServerInput,
      }),
    );
    if (result.turnId !== expectedTurnId) {
      throw new AppServerRequestError('turn/steer', 'post-dispatch');
    }
    return {
      acceptedBy: 'turn/steer',
      targetThreadId,
      turnId: result.turnId,
    };
  }

  const result = parseTurnResponse(
    'turn/start',
    turnStartResultSchema,
    await client.request('turn/start', {
      threadId: targetThreadId,
      input: appServerInput,
    }),
  );
  return {
    acceptedBy: 'turn/start',
    targetThreadId,
    turnId: result.turn.id,
  };
}

async function readTargetThread(client: AppServerClient, targetThreadId: string) {
  try {
    return await readThread(client, targetThreadId);
  } catch (error) {
    if (error instanceof ZodError) {
      throw new AppServerRequestError('thread/read', 'post-dispatch');
    }
    throw error;
  }
}

function parseTurnResponse<T>(
  method: 'turn/start' | 'turn/steer',
  schema: {
    readonly safeParse: (value: unknown) => { success: true; data: T } | { success: false };
  },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new AppServerRequestError(method, 'post-dispatch');
  }
  return parsed.data;
}
