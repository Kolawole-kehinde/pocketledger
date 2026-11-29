import { ConflictException } from '@nestjs/common';

import type { CreateJournalPostingInput } from '../types/journal.types.js';

const SOURCE_OPERATION_UNIQUE_CONSTRAINT =
  'journal_transactions_source_operation_unique';

export class DuplicateJournalPostingException extends ConflictException {
  constructor(input: CreateJournalPostingInput) {
    super({
      code: 'DUPLICATE_JOURNAL_POSTING',
      message: 'A journal was already posted for this source operation.',
      sourceModule: input.sourceModule,
      sourceReference: input.sourceReference,
      postingPurpose: input.postingPurpose,
    });
  }
}

interface PostgresErrorLike {
  code?: unknown;
  constraint?: unknown;
  cause?: unknown;
}

/**
 * Detects the duplicate source-operation violation without masking unrelated
 * database failures. Drizzle wraps the pg error in `cause`.
 */
export function isDuplicateJournalPostingError(error: unknown): boolean {
  let current = error;

  while (current && typeof current === 'object') {
    const candidate = current as PostgresErrorLike;

    if (
      candidate.code === '23505' &&
      candidate.constraint === SOURCE_OPERATION_UNIQUE_CONSTRAINT
    ) {
      return true;
    }

    current = candidate.cause;
  }

  return false;
}
