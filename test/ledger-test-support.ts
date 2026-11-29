import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../src/infrastructure/database/schema/index.js';
import type { Database } from '../src/infrastructure/database/database.types.js';
import { JournalTransactionRepository } from '../src/modules/ledger/repositories/journal-transaction.repository.js';
import { BalanceRepository } from '../src/modules/ledger/repositories/balance.repository.js';
import { BalancePolicy } from '../src/modules/ledger/policies/balance.policy.js';
import { BalanceService } from '../src/modules/ledger/services/balance.service.js';
import { JournalTransactionService } from '../src/modules/ledger/services/journal-transaction.service.js';
import type { CreateJournalPostingInput } from '../src/modules/ledger/types/journal.types.js';

if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

export function createTestPool(max = 20): Pool {
  if (!TEST_DATABASE_URL) {
    throw new Error('TEST_DATABASE_URL is required for ledger integration tests.');
  }

  return new Pool({
    connectionString: TEST_DATABASE_URL,
    max,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });
}

export function createTestDb(pool: Pool): Database {
  return drizzle(pool, { schema });
}

export interface Services {
  journalService: JournalTransactionService;
  journalRepository: JournalTransactionRepository;
  balanceService: BalanceService;
  balanceRepository: BalanceRepository;
  balancePolicy: BalancePolicy;
}

export function createServices(db: Database): Services {
  const journalRepository = new JournalTransactionRepository(db);
  const balanceRepository = new BalanceRepository();
  const balancePolicy = new BalancePolicy();
  const balanceService = new BalanceService(balanceRepository, balancePolicy);
  const journalService = new JournalTransactionService(
    db,
    journalRepository,
    balanceService,
  );

  return {
    journalService,
    journalRepository,
    balanceService,
    balanceRepository,
    balancePolicy,
  };
}

export interface LedgerFixture {
  currencyCode: string;
  walletId: string;
  savingsId: string;
  systemCashId: string;
  systemRevenueId: string;
  chartIds: string[];
  systemDefinitionIds: string[];
  accountIds: string[];
  cleanup: () => Promise<void>;
}

function randomCurrencyCode(): string {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  return Array.from(randomBytes(3))
    .map((byte) => letters[byte % letters.length])
    .join('');
}

/**
 * Creates a fully isolated set of ledger accounts backed by real rows.
 * All created rows are removed by cleanup(); no truncation is used so the
 * suite can run alongside other integration suites against the same database.
 */
export async function createLedgerFixture(pool: Pool): Promise<LedgerFixture> {
  const db = createTestDb(pool);
  const tag = randomUUID();
  const currencyCode = randomCurrencyCode();

  const chartIds = {
    wallet: randomUUID(),
    savings: randomUUID(),
    cash: randomUUID(),
    revenue: randomUUID(),
  };

  const systemDefinitionIds = {
    cash: randomUUID(),
    revenue: randomUUID(),
  };

  const accountIds = {
    wallet: randomUUID(),
    savings: randomUUID(),
    cash: randomUUID(),
    revenue: randomUUID(),
  };

  await db.transaction(async (tx) => {
    await tx.insert(schema.currencies).values({
      id: randomUUID(),
      code: currencyCode,
      name: `Test currency ${tag}`,
      minorUnit: 2,
      isActive: true,
    });

    await tx.insert(schema.chartOfAccounts).values([
      {
        id: chartIds.wallet,
        code: `${tag}-wallet`,
        name: 'Test wallet asset',
        accountType: 'ASSETS',
        normalBalance: 'DEBIT',
      },
      {
        id: chartIds.savings,
        code: `${tag}-savings`,
        name: 'Test savings liability',
        accountType: 'LIABILITY',
        normalBalance: 'CREDIT',
      },
      {
        id: chartIds.cash,
        code: `${tag}-cash`,
        name: 'Test system cash',
        accountType: 'ASSETS',
        normalBalance: 'DEBIT',
      },
      {
        id: chartIds.revenue,
        code: `${tag}-revenue`,
        name: 'Test system revenue',
        accountType: 'REVENUE',
        normalBalance: 'CREDIT',
      },
    ]);

    await tx.insert(schema.systemAccountDefinitions).values([
      {
        id: systemDefinitionIds.cash,
        code: `${tag}-cash-def`,
        name: 'Test cash definition',
        chartAccountId: chartIds.cash,
        accountPurpose: 'SYSTEM_CASH',
        allowNegativeBalance: true,
        isActive: true,
      },
      {
        id: systemDefinitionIds.revenue,
        code: `${tag}-revenue-def`,
        name: 'Test revenue definition',
        chartAccountId: chartIds.revenue,
        accountPurpose: 'SYSTEM_REVENUE',
        allowNegativeBalance: true,
        isActive: true,
      },
    ]);

    await tx.insert(schema.ledgerAccounts).values([
      {
        id: accountIds.wallet,
        chartAccountId: chartIds.wallet,
        ownerType: 'CUSTOMER',
        accountPurpose: 'SPENDABLE_WALLET',
        walletId: randomUUID(),
        currency: currencyCode,
        status: 'ACTIVE',
      },
      {
        id: accountIds.savings,
        chartAccountId: chartIds.savings,
        ownerType: 'CUSTOMER',
        accountPurpose: 'LOCKED_SAVINGS',
        walletId: randomUUID(),
        currency: currencyCode,
        status: 'ACTIVE',
      },
      {
        id: accountIds.cash,
        chartAccountId: chartIds.cash,
        ownerType: 'SYSTEM',
        accountPurpose: 'SYSTEM_CASH',
        systemAccountDefinitionId: systemDefinitionIds.cash,
        currency: currencyCode,
        status: 'ACTIVE',
      },
      {
        id: accountIds.revenue,
        chartAccountId: chartIds.revenue,
        ownerType: 'SYSTEM',
        accountPurpose: 'SYSTEM_REVENUE',
        systemAccountDefinitionId: systemDefinitionIds.revenue,
        currency: currencyCode,
        status: 'ACTIVE',
      },
    ]);
  });

  const allAccountIds = Object.values(accountIds);
  const allChartIds = Object.values(chartIds);
  const allDefinitionIds = Object.values(systemDefinitionIds);

  return {
    currencyCode,
    walletId: accountIds.wallet,
    savingsId: accountIds.savings,
    systemCashId: accountIds.cash,
    systemRevenueId: accountIds.revenue,
    chartIds: allChartIds,
    systemDefinitionIds: allDefinitionIds,
    accountIds: allAccountIds,
    cleanup: async () => {
      await pool.query(
        `DELETE FROM ledger_entries WHERE currency = $1`,
        [currencyCode],
      );
      await pool.query(
        `DELETE FROM journal_transactions WHERE currency = $1`,
        [currencyCode],
      );
      await pool.query(
        `DELETE FROM ledger_account_balances WHERE ledger_account_id = ANY($1::uuid[])`,
        [allAccountIds],
      );
      await pool.query(
        `DELETE FROM ledger_accounts WHERE id = ANY($1::uuid[])`,
        [allAccountIds],
      );
      await pool.query(
        `DELETE FROM "system-account-definitions" WHERE id = ANY($1::uuid[])`,
        [allDefinitionIds],
      );
      await pool.query(
        `DELETE FROM chart_of_accounts WHERE id = ANY($1::uuid[])`,
        [allChartIds],
      );
      await pool.query(`DELETE FROM currencies WHERE code = $1`, [currencyCode]);
    },
  };
}

export function posting(
  fixture: LedgerFixture,
  overrides: Partial<CreateJournalPostingInput> = {},
): CreateJournalPostingInput {
  const reference = overrides.sourceReference ?? randomUUID();
  return {
    sourceModule: 'ledger-integration-test',
    sourceReference: reference,
    postingPurpose: 'TEST_POSTING',
    transactionType: 'TRANSFER',
    entries: [
      {
        ledgerAccountId: fixture.systemCashId,
        direction: 'CREDIT',
        amount: 1_000n,
      },
      {
        ledgerAccountId: fixture.walletId,
        direction: 'DEBIT',
        amount: 1_000n,
      },
    ],
    ...overrides,
  };
}

export interface BalanceRow {
  ledgerAccountId: string;
  totalDebits: bigint;
  totalCredits: bigint;
  postedBalance: bigint;
  heldAmount: bigint;
  version: bigint;
  lastEntryAt: Date | null;
}

export async function readBalance(
  pool: Pool,
  ledgerAccountId: string,
): Promise<BalanceRow | undefined> {
  const { rows } = await pool.query(
    `SELECT ledger_account_id, total_debits, total_credits, posted_balance,
            held_amount, version, last_entry_at
     FROM ledger_account_balances WHERE ledger_account_id = $1`,
    [ledgerAccountId],
  );

  const row = rows[0];
  if (!row) return undefined;

  return {
    ledgerAccountId: row.ledger_account_id,
    totalDebits: BigInt(row.total_debits),
    totalCredits: BigInt(row.total_credits),
    postedBalance: BigInt(row.posted_balance),
    heldAmount: BigInt(row.held_amount),
    version: BigInt(row.version),
    lastEntryAt: row.last_entry_at,
  };
}

export async function readJournalAndEntries(
  pool: Pool,
  sourceReference: string,
) {
  const journalResult = await pool.query(
    `SELECT id, reference, status, currency, posted_at
     FROM journal_transactions WHERE source_reference = $1`,
    [sourceReference],
  );

  const journal = journalResult.rows[0];
  if (!journal) return { journal: undefined, entries: [] };

  const entriesResult = await pool.query(
    `SELECT id, ledger_account_id, entry_type, amount, currency, sequence_number
     FROM ledger_entries WHERE journal_transaction_id = $1
     ORDER BY sequence_number`,
    [journal.id],
  );

  return { journal, entries: entriesResult.rows };
}
