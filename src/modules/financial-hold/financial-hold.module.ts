import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DatabaseModule } from '../../infrastructure/database/database.module.js';
import { LedgerModule } from '../ledger/ledger.module.js';
import { FinancialHoldRepository } from './repositories/hold.repository.js';
import { PlaceHoldOperation } from './operations/place-hold.operation.js';
import { CaptureHoldOperation } from './operations/capture-hold.operation.js';
import { ReleaseHoldOperation } from './operations/release-hold.operation.js';
import { ExpireHoldOperation } from './operations/expire-hold.operation.js';
import { FinancialHoldService } from './services/financial-hold.service.js';
import { FinancialHoldReconciliationService } from './reconciliation/financial-hold-reconciliation.service.js';
import {
  DEFAULT_FINANCIAL_HOLD_EXPIRY_OPTIONS,
  FINANCIAL_HOLD_EXPIRY_OPTIONS,
  FinancialHoldExpiryWorker,
  FinancialHoldExpiryWorkerOptions,
} from './workers/financial-hold-expiry.worker.js';

@Module({
  imports: [DatabaseModule, LedgerModule],
  providers: [
    FinancialHoldService,
    FinancialHoldRepository,
    FinancialHoldReconciliationService,

    PlaceHoldOperation,
    CaptureHoldOperation,
    ReleaseHoldOperation,
    ExpireHoldOperation,

    {
      provide: FINANCIAL_HOLD_EXPIRY_OPTIONS,
      inject: [ConfigService],
      useFactory: (
        configService: ConfigService,
      ): FinancialHoldExpiryWorkerOptions => ({
        enabled:
          configService.get<boolean>('FINANCIAL_HOLD_EXPIRY_ENABLED') ??
          DEFAULT_FINANCIAL_HOLD_EXPIRY_OPTIONS.enabled,
        intervalMs:
          configService.get<number>('FINANCIAL_HOLD_EXPIRY_INTERVAL_MS') ??
          DEFAULT_FINANCIAL_HOLD_EXPIRY_OPTIONS.intervalMs,
        batchSize:
          configService.get<number>('FINANCIAL_HOLD_EXPIRY_BATCH_SIZE') ??
          DEFAULT_FINANCIAL_HOLD_EXPIRY_OPTIONS.batchSize,
        maxBatchesPerRun:
          configService.get<number>(
            'FINANCIAL_HOLD_EXPIRY_MAX_BATCHES_PER_RUN',
          ) ?? DEFAULT_FINANCIAL_HOLD_EXPIRY_OPTIONS.maxBatchesPerRun,
      }),
    },

    FinancialHoldExpiryWorker,
  ],
  exports: [FinancialHoldService, FinancialHoldReconciliationService],
})
export class FinancialHoldModule {}
