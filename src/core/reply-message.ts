import { deliveryRecordSchema, type DeliveryRecord } from '../domain/delivery.js';
import {
  agentIdentityV2Schema,
  type AgentIdentityV2,
  type EndpointThreadAddress,
} from '../domain/envelope.js';

export interface ReplyDeliveryRequest {
  readonly sender: AgentIdentityV2;
  readonly target: EndpointThreadAddress;
  readonly correlationId: string;
}

export function prepareReplyDelivery(
  original: DeliveryRecord,
  sender: AgentIdentityV2,
): ReplyDeliveryRequest {
  const validatedOriginal = deliveryRecordSchema.parse(original);
  const validatedSender = agentIdentityV2Schema.parse(sender);
  if (
    validatedSender.address.endpointId !== validatedOriginal.targetEndpointId ||
    validatedSender.address.threadId !== validatedOriginal.targetThreadId
  ) {
    throw new Error('Reply sender is not the original delivery target');
  }
  return {
    sender: validatedSender,
    target: {
      scheme: 'codex-thread',
      endpointId: validatedOriginal.senderEndpointId,
      threadId: validatedOriginal.senderThreadId,
    },
    correlationId: validatedOriginal.messageId,
  };
}
