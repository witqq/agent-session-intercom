import { createHash } from 'node:crypto';
import { messageIdKey, type DeliveryRecord } from './delivery.js';

// A display reference only. Authorization and correlation still use the original record.
export function replyCode(messageId: string): string {
  return createHash('sha256').update(messageIdKey(messageId)).digest('hex').slice(0, 12);
}

export function isReplyCode(value: string): boolean {
  return /^[a-f0-9]{12}$/i.test(value);
}

export function findByReplyCode(records: readonly DeliveryRecord[], code: string) {
  const key = code.toLowerCase();
  const matches = records.filter((record) => replyCode(record.messageId) === key);
  if (matches.length > 1) {
    throw new Error('Ambiguous reply code. Use the full messageId from the sender receipt.');
  }
  return matches[0];
}
