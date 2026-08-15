import { AppServerRequestError } from './client.js';
import type { DeliveryFailureClassification } from '../domain/delivery.js';

export function classifyAppServerDispatchError(error: unknown): DeliveryFailureClassification {
  if (!(error instanceof AppServerRequestError)) {
    return 'rejected';
  }
  if (error.code === -32_001) {
    return 'retryable';
  }
  if (error.method.startsWith('turn/') && error.phase === 'post-dispatch') {
    return 'unknown';
  }
  if (
    error.phase === 'pre-dispatch' ||
    (error.phase === 'post-dispatch' && !error.method.startsWith('turn/'))
  ) {
    return 'retryable';
  }
  return 'rejected';
}
