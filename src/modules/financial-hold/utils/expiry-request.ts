import { createHash } from 'node:crypto';
import type { ExpireHoldRequest } from '../types/financial-hold.types.js';

/**
 * Deterministic EXPIRE request for a hold.
 *
 * Retries from a worker (or a different worker instance) therefore reuse the
 * same idempotency tuple and request hash: a hold is released at most once,
 * and a retry after an ambiguous commit replays the committed operation
 * instead of mutating state again.
 */
export function buildExpireHoldRequest(holdId: string): ExpireHoldRequest {
  return {
    holdId,
    reference: `EXPIRE-${holdId}`,
    reason: 'Financial hold expired automatically.',
    idempotencyScopeId: holdId,
    idempotencyKey: 'expire',
    requestHash: createHash('sha256').update(`EXPIRE:${holdId}`).digest('hex'),
    actor: { type: 'SYSTEM', id: null },
  };
}
