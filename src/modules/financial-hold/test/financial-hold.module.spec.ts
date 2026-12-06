import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import {
  DATABASE,
  DATABASE_POOL,
} from '../../../infrastructure/database/database.provider.js';
import { FinancialHoldModule } from '../financial-hold.module.js';
import { FinancialHoldService } from '../services/financial-hold.service.js';
import {
  DEFAULT_FINANCIAL_HOLD_EXPIRY_OPTIONS,
  FINANCIAL_HOLD_EXPIRY_OPTIONS,
  FinancialHoldExpiryWorker,
} from '../workers/financial-hold-expiry.worker.js';

describe('FinancialHoldModule', () => {
  it('provides the hold service and the expiry worker', async () => {
    const module = await Test.createTestingModule({
      imports: [FinancialHoldModule],
    })
      .overrideProvider(DATABASE_POOL)
      .useValue({})
      .overrideProvider(DATABASE)
      .useValue({})
      .overrideProvider(FINANCIAL_HOLD_EXPIRY_OPTIONS)
      .useValue({
        ...DEFAULT_FINANCIAL_HOLD_EXPIRY_OPTIONS,
        enabled: false,
      })
      .compile();

    expect(module.get(FinancialHoldService)).toBeInstanceOf(
      FinancialHoldService,
    );
    expect(module.get(FinancialHoldExpiryWorker)).toBeInstanceOf(
      FinancialHoldExpiryWorker,
    );

    await module.close();
  });
});
