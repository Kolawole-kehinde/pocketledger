import { Inject, Injectable } from '@nestjs/common';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { DATABASE } from '../../../infrastructure/database/database.provider.js';
import type {
  Database,
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../../infrastructure/database/database.types.js';
import {
  chartOfAccounts,
  JournalTransaction,
  journalTransactions,
  LedgerAccount,
  ledgerAccounts,
  ledgerEntries,
  LedgerEntry,
  NewJournalTransaction,
  NewLedgerEntry,
  systemAccountDefinitions,
} from '../../../infrastructure/database/schema/index.js';

@Injectable()
export class JournalTransactionRepository {
  constructor(
    @Inject(DATABASE)
    private readonly db: Database,
  ) {}

  /**
   * Fetches ledger accounts matching the supplied IDs. Pass the active
   * transaction when posting is composed into another workflow so the
   * preliminary read sees that workflow's uncommitted state.
   * Missing accounts are handled by the service.
   */
  async findLedgerAccountsByIds(
    ids: string[],
    executor: DatabaseExecutor = this.db,
  ): Promise<LedgerAccount[]> {
    if (ids.length === 0) {
      return [];
    }
    return executor
      .select()
      .from(ledgerAccounts)
      .where(inArray(ledgerAccounts.id, ids));
  }

  /**
   * Locks ledger accounts inside an active transaction.
   * Sorting IDs gives concurrent operations a consistent
   * account-locking order and helps reduce deadlocks.
   */
  async lockLedgerAccountsByIds(
    tx: DatabaseTransaction,
    ids: string[],
  ): Promise<LedgerAccount[]> {
    if (ids.length === 0) {
      return [];
    }

    const uniqueIds = [...new Set(ids)];

    return tx
      .select()
      .from(ledgerAccounts)
      .where(inArray(ledgerAccounts.id, uniqueIds))
      .orderBy(asc(ledgerAccounts.id))
      .for('update');
  }

  /**
   * Inserts a journal header inside the supplied transaction.
   */
  async createJournalTransaction(
    tx: DatabaseTransaction,
    data: NewJournalTransaction,
  ): Promise<JournalTransaction | null> {
    const [journal] = await tx
      .insert(journalTransactions)
      .values(data)
      .returning();

    return journal ?? null;
  }

  /**
   * Bulk inserts journal entries inside the supplied transaction.
   */
  async createJournalEntries(
    tx: DatabaseTransaction,
    entries: NewLedgerEntry[],
  ): Promise<LedgerEntry[]> {
    if (entries.length === 0) {
      return [];
    }

    return tx
    .insert(ledgerEntries)
    .values(entries)
    .returning();
  }

  //Marks a journal as posted inside the supplied transaction.
  async markJournalAsPosted(
    tx: DatabaseTransaction,
    journalId: string,
    postedAt: Date,
  ): Promise<JournalTransaction | null> {
    const [journal] = await tx
      .update(journalTransactions)
      .set({
        status: 'POSTED',
        postedAt,
      })
      .where(eq(journalTransactions.id, journalId))
      .returning();

    return journal ?? null;
  }

  /**
   * Reads the authoritative negative-balance setting for system account
   * definitions. Called inside the posting transaction so the policy decision
   * uses the same committed snapshot as the journal and balance updates.
   */
  async findAllowNegativeBalanceByDefinitionIds(
    tx: DatabaseTransaction,
    definitionIds: string[],
  ): Promise<Map<string, boolean>> {
    const uniqueIds = [...new Set(definitionIds)];

    if (uniqueIds.length === 0) {
      return new Map();
    }

    const rows = await tx
      .select({
        id: systemAccountDefinitions.id,
        allowNegativeBalance: systemAccountDefinitions.allowNegativeBalance,
      })
      .from(systemAccountDefinitions)
      .where(inArray(systemAccountDefinitions.id, uniqueIds));

    return new Map(
      rows.map((row) => [row.id, row.allowNegativeBalance]),
    );
  }

  async findNormalBalancesByChartAccountIds(
  tx: DatabaseTransaction,
  chartAccountIds: string[],
): Promise<{ chartAccountId: string; normalBalance: 'DEBIT' | 'CREDIT' }[]> {
  const uniqueIds = [...new Set(chartAccountIds)];

  if (uniqueIds.length === 0) {
    return [];
  }

  return tx
    .select({
      chartAccountId: chartOfAccounts.id,
      normalBalance: chartOfAccounts.normalBalance,
    })
    .from(chartOfAccounts)
    .where(inArray(chartOfAccounts.id, uniqueIds));
}

  async findAccountCaptureConfigurationsByIds(
    tx: DatabaseTransaction,
    ids: string[],
  ): Promise<
    Map<
      string,
      { normalBalance: 'DEBIT' | 'CREDIT'; allowNegativeBalance: boolean | null }
    >
  > {
    const uniqueIds = [...new Set(ids)];

    if (uniqueIds.length === 0) {
      return new Map();
    }

    const rows = await tx
      .select({
        id: ledgerAccounts.id,
        normalBalance: chartOfAccounts.normalBalance,
        allowNegativeBalance: systemAccountDefinitions.allowNegativeBalance,
      })
      .from(ledgerAccounts)
      .innerJoin(
        chartOfAccounts,
        eq(ledgerAccounts.chartAccountId, chartOfAccounts.id),
      )
      .leftJoin(
        systemAccountDefinitions,
        eq(
          ledgerAccounts.systemAccountDefinitionId,
          systemAccountDefinitions.id,
        ),
      )
      .where(inArray(ledgerAccounts.id, uniqueIds));

    return new Map(
      rows.map((row) => [
        row.id,
        {
          normalBalance: row.normalBalance,
          allowNegativeBalance: row.allowNegativeBalance ?? null,
        },
      ]),
    );
  }

  async getDatabaseNow(tx: DatabaseTransaction): Promise<Date> {
    const result = await tx.execute(
      sql`SELECT clock_timestamp()::text AS now`,
    );
    const rows = result.rows as Array<{ now: string }>;
    const value = rows[0]?.now;
    if (!value) {
      throw new Error('Database clock_timestamp() returned no value.');
    }
    return new Date(value);
  }
}
