import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module.js';
import { BalanceRepository } from './repositories/balance.repository.js';
import { BalancePolicy } from './policies/balance.policy.js';
import { BalanceService } from './services/balance.service.js';
import { JournalTransactionRepository } from './repositories/journal-transaction.repository.js';
import { JournalTransactionService } from './services/journal-transaction.service.js';

@Module({
  imports: [DatabaseModule],
  providers: [
    BalanceRepository,
    BalancePolicy,
    BalanceService,
    JournalTransactionRepository,
    JournalTransactionService,
  ],
  exports: [
    BalanceRepository,
    JournalTransactionRepository,
    BalanceService,
    JournalTransactionService,
  ],
})
export class LedgerModule {}
