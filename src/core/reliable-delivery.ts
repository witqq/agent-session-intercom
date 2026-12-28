import {
  deliveryRequestDigest,
  normalizeDeliveryRequest,
  retryDelayMs,
  validateMessageId,
  validateRetryPolicy,
  type DeliveryErrorClassifier,
  type DeliveryLedger,
  type DeliveryRecord,
  type DeliveryRequestInput,
  type DeliverySettlement,
  type RetryPolicy,
} from '../domain/delivery.js';
import { createEnvelopeV2, type IntercomEnvelopeV2 } from '../domain/envelope.js';
import { validatePositiveSafeInteger } from '../domain/primitives.js';
import type { AppServerAcceptance } from './send-message.js';

interface ReliableDeliveryResultBase {
  readonly type: 'message-delivery';
  readonly version: 2;
  readonly messageId: string;
  readonly sentAt: string;
  readonly expiresAt: string;
  readonly attempt: number;
}

export type ReliableDeliveryResult =
  | (ReliableDeliveryResultBase & {
      readonly status: 'delivered';
      readonly acceptedBy: 'turn/start' | 'turn/steer';
      readonly targetThreadId: string;
      readonly turnId: string;
    })
  | (ReliableDeliveryResultBase & {
      readonly status: 'rejected';
      readonly reason: 'expired' | 'refused' | 'pre-dispatch';
    })
  | (ReliableDeliveryResultBase & {
      readonly status: 'unknown';
      readonly reason: 'ambiguous' | 'contended';
    });

export interface ReliableDeliveryOptions extends DeliveryRequestInput {
  readonly store: DeliveryLedger;
  readonly dispatch: (envelope: IntercomEnvelopeV2) => Promise<AppServerAcceptance>;
  readonly classifyDispatchError: DeliveryErrorClassifier;
  readonly messageId?: string;
  readonly retryUnknown?: boolean;
  readonly retryPolicy?: RetryPolicy;
  readonly leaseMs?: number;
  readonly contenderWaitMs?: number;
  readonly contenderPollMs?: number;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly jitterSample?: () => number;
}

const DEFAULT_RETRY_POLICY: RetryPolicy = {
  retryCount: 2,
  initialDelayMs: 250,
  backoff: 2,
  jitter: 0.2,
};

export async function deliverReliably(
  options: ReliableDeliveryOptions,
): Promise<ReliableDeliveryResult> {
  const requestedMessageId = validateMessageId(options.messageId);
  const request = normalizeDeliveryRequest(options);
  const requestDigest = deliveryRequestDigest(request);
  const retryPolicy = validateRetryPolicy(options.retryPolicy ?? DEFAULT_RETRY_POLICY);
  const leaseMs = validatePositiveSafeInteger(
    options.leaseMs ?? request.ttlMs + 60_000,
    'Delivery lease',
  );
  const contenderWaitMs = validatePositiveSafeInteger(
    options.contenderWaitMs ?? 2_000,
    'Contender wait',
  );
  const contenderPollMs = validatePositiveSafeInteger(
    options.contenderPollMs ?? 20,
    'Contender poll interval',
  );
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const jitterSample = options.jitterSample ?? Math.random;
  const reservation = await options.store.reserveDelivery({
    messageId: requestedMessageId,
    requestDigest,
    senderEndpointId: request.sender.address.endpointId,
    senderThreadId: request.sender.address.threadId,
    targetEndpointId: request.target.endpointId,
    targetThreadId: request.target.threadId,
    ttlMs: request.ttlMs,
    now: now(),
    leaseMs,
    retryUnknown: options.retryUnknown ?? false,
  });

  // Preserve the spelling on an existing receipt for replies to older envelopes.
  const { messageId } = reservation.record;
  if (reservation.kind === 'settled') {
    return toDeliveryResult(reservation.record);
  }
  if (reservation.kind === 'contender') {
    let remainingWaitMs = contenderWaitMs;
    while (remainingWaitMs > 0) {
      const delay = Math.min(contenderPollMs, remainingWaitMs);
      await sleep(delay);
      remainingWaitMs -= delay;
      const record = await options.store.getDelivery(messageId);
      if (record !== undefined && record.status !== 'prepared') {
        return toDeliveryResult(record);
      }
    }
    return {
      type: 'message-delivery',
      version: 2,
      status: 'unknown',
      messageId,
      sentAt: reservation.record.sentAt,
      expiresAt: reservation.record.expiresAt,
      attempt: reservation.record.attempt,
      reason: 'contended',
    };
  }

  const envelope = createEnvelopeV2({
    messageId,
    sentAt: reservation.record.sentAt,
    expiresAt: reservation.record.expiresAt,
    ...(request.correlationId === undefined ? {} : { correlationId: request.correlationId }),
    text: request.content.text,
    sender: request.sender,
    target: request.target,
  });

  for (let retryIndex = 0; ; retryIndex += 1) {
    if (now() >= Date.parse(reservation.record.expiresAt)) {
      return settle(options.store, messageId, reservation.leaseOwner, now(), {
        status: 'rejected',
        reason: 'expired',
      });
    }
    try {
      const accepted = await options.dispatch(envelope);
      return settle(options.store, messageId, reservation.leaseOwner, now(), {
        status: 'delivered',
        ...accepted,
      });
    } catch (error) {
      const classification = options.classifyDispatchError(error);
      if (classification === 'unknown') {
        return settle(options.store, messageId, reservation.leaseOwner, now(), {
          status: 'unknown',
          reason: 'ambiguous',
        });
      }
      if (classification === 'rejected' || retryIndex >= retryPolicy.retryCount) {
        return settle(options.store, messageId, reservation.leaseOwner, now(), {
          status: 'rejected',
          reason: classification === 'rejected' ? 'refused' : 'pre-dispatch',
        });
      }
      const delay = retryDelayMs(retryPolicy, retryIndex, jitterSample());
      if (now() + delay >= Date.parse(reservation.record.expiresAt)) {
        return settle(options.store, messageId, reservation.leaseOwner, now(), {
          status: 'rejected',
          reason: 'expired',
        });
      }
      await sleep(delay);
    }
  }
}

async function settle(
  store: DeliveryLedger,
  messageId: string,
  leaseOwner: string,
  now: number,
  settlement: DeliverySettlement,
): Promise<ReliableDeliveryResult> {
  return toDeliveryResult(await store.settleDelivery(messageId, leaseOwner, settlement, now));
}

function toDeliveryResult(record: DeliveryRecord): ReliableDeliveryResult {
  if (record.status === 'prepared') {
    throw new Error('Prepared delivery does not have a public terminal result');
  }
  const base = {
    type: 'message-delivery' as const,
    version: 2 as const,
    messageId: record.messageId,
    sentAt: record.sentAt,
    expiresAt: record.expiresAt,
    attempt: record.attempt,
  };
  return record.status === 'delivered'
    ? {
        ...base,
        status: 'delivered',
        acceptedBy: record.acceptedBy,
        targetThreadId: record.targetThreadId,
        turnId: record.turnId,
      }
    : record.status === 'rejected'
      ? { ...base, status: 'rejected', reason: record.reason }
      : { ...base, status: 'unknown', reason: record.reason };
}
