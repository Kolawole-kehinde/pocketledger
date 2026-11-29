import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import {
  DATABASE,
  DATABASE_POOL,
} from '../../../infrastructure/database/database.provider.js';
import { LedgerModule } from '../ledger.module.js';
import { BalanceService } from '../services/balance.service.js';
import { JournalTransactionService } from '../services/journal-transaction.service.js';

describe('LedgerModule', () => {
  it('provides and exports the journal and balance services', async () => {
    const module = await Test.createTestingModule({
      imports: [LedgerModule],
    })
      .overrideProvider(DATABASE_POOL)
      .useValue({})
      .overrideProvider(DATABASE)
      .useValue({})
      .compile();

    expect(module.get(JournalTransactionService)).toBeInstanceOf(
      JournalTransactionService,
    );
    expect(module.get(BalanceService)).toBeInstanceOf(BalanceService);

    await module.close();
  });
});
