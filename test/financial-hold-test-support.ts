import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import * as schema from '../src/infrastructure/database/schema/index.js';
import type { Database } from '../src/infrastructure/database/database.types.js';
import { FinancialHoldService } from '../src/modules/financial-hold/services/financial-hold.service.js';
import { PlaceHoldOperation } from '../src/modules/financial-hold/operations/place-hold.operation.js';
import { CaptureHoldOperation } from '../src/modules/financial-hold/operations/capture-hold.operation.js';
import { ReleaseHoldOperation } from '../src/modules/financial-hold/operations/release-hold.operation.js';
import { ExpireHoldOperation } from '../src/modules/financial-hold/operations/expire-hold.operation.js';
import { FinancialHoldRepository } from '../src/modules/financial-hold/repositories/hold.repository.js';
import { FinancialHoldReconciliationService } from '../src/modules/financial-hold/reconciliation/financial-hold-reconciliation.service.js';
import type {
  CaptureHoldRequest,
  ExpireHoldRequest,
  PlaceHoldRequest,
  ReleaseHoldRequest,
} from '../src/modules/financial-hold/types/financial-hold.types.js';
import { BalanceRepository } from '../src/modules/ledger/repositories/balance.repository.js';
import { JournalTransactionRepository } from '../src/modules/ledger/repositories/journal-transaction.repository.js';
import { BalancePolicy } from '../src/modules/ledger/policies/balance.policy.js';
import { BalanceService } from '../src/modules/ledger/services/balance.service.js';
import { JournalTransactionService } from '../src/modules/ledger/services/journal-transaction.service.js';
import {
  createTestDb,
  withFinancialRecordCleanup,
} from './ledger-test-support.js';

export interface FinancialHoldServices {
  service: FinancialHoldService;
  holdRepository: FinancialHoldRepository;
  journalService: JournalTransactionService;
  reconciliationService: FinancialHoldReconciliationService;
}

export function createFinancialHoldServices(pool: Pool): FinancialHoldServices {
  const db: Database = createTestDb(pool);
  const holdRepository = new FinancialHoldRepository(db);
  const balanceRepository = new BalanceRepository();
  const journalTransactionRepository = new JournalTransactionRepository(db);
  const balanceService = new BalanceService(
    balanceRepository,
    new BalancePolicy(),
  );
  const journalService = new JournalTransactionService(
    db,
    journalTransactionRepository,
    balanceService,
  );

  const placeHoldOperation = new PlaceHoldOperation(
    holdRepository,
    balanceRepository,
    journalTransactionRepository,
  );
  const captureHoldOperation = new CaptureHoldOperation(
    holdRepository,
    balanceRepository,
    journalTransactionRepository,
    journalService,
  );
  const releaseHoldOperation = new ReleaseHoldOperation(
    holdRepository,
    balanceRepository,
    journalTransactionRepository,
  );
  const expireHoldOperation = new ExpireHoldOperation(
    holdRepository,
    balanceRepository,
    journalTransactionRepository,
  );

  return {
    service: new FinancialHoldService(
      db,
      placeHoldOperation,
      captureHoldOperation,
      releaseHoldOperation,
      expireHoldOperation,
      holdRepository,
    ),
    holdRepository,
    journalService,
    reconciliationService: new FinancialHoldReconciliationService(db),
  };
}

export interface FinancialHoldFixture {
  currencyCode: string;
  walletAId: string;
  walletBId: string;
  captureDestinationId: string;
  accountIds: string[];
  chartIds: string[];
  systemDefinitionIds: string[];
  cleanup: () => Promise<void>;
}

function randomCurrencyCode(): string {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  return Array.from(randomBytes(3))
    .map((byte) => letters[byte % letters.length])
    .join('');
}

function pgErrorDetails(error: unknown): {
  code?: string;
  constraint?: string;
} {
  const direct = error as {
    code?: string;
    constraint?: string;
    cause?: { code?: string; constraint?: string };
  };
  if (direct?.code) {
    return { code: direct.code, constraint: direct.constraint };
  }
  if (direct?.cause?.code) {
    return {
      code: direct.cause.code,
      constraint: direct.cause.constraint,
    };
  }
  return {};
}

/**
 * A 3-character currency code has a small namespace and the shared test
 * database may still contain rows from an interrupted earlier run. Retry the
 * fixture transaction with a fresh code instead of failing on the unique
 * constraint.
 */
function isCurrencyCodeConflict(error: unknown): boolean {
  const { code, constraint } = pgErrorDetails(error);
  return code === '23505' && constraint === 'currencies_code_unique';
}

/**
 * Creates two isolated, customer-owned spendable wallets with funded balance
 * projections plus a system capture destination. All rows are deleted by
 * cleanup(), so suites can share the test database without truncation.
 */
export async function createFinancialHoldFixture(
  pool: Pool,
): Promise<FinancialHoldFixture> {
  const db = createTestDb(pool);
  const tag = randomUUID();
  let currencyCode = randomCurrencyCode();

  const chartIds = {
    walletA: randomUUID(),
    walletB: randomUUID(),
    destination: randomUUID(),
    funding: randomUUID(),
  };
  const accountIds = {
    walletA: randomUUID(),
    walletB: randomUUID(),
    destination: randomUUID(),
    funding: randomUUID(),
  };
  const definitionIds = {
    destination: randomUUID(),
    funding: randomUUID(),
  };

  const MAX_CURRENCY_ATTEMPTS = 25;
  for (let attempt = 1; ; attempt++) {
    try {
      await db.transaction(async (tx) => {
        await tx.insert(schema.currencies).values({
          id: randomUUID(),
          code: currencyCode,
          name: `Financial hold test currency ${tag}`,
          minorUnit: 2,
          isActive: true,
        });

        await tx.insert(schema.chartOfAccounts).values([
          {
            id: chartIds.walletA,
            code: `${tag}-a`,
            name: 'Financial hold test wallet A',
            accountType: 'LIABILITY',
            normalBalance: 'CREDIT',
          },
          {
            id: chartIds.walletB,
            code: `${tag}-b`,
            name: 'Financial hold test wallet B',
            accountType: 'LIABILITY',
            normalBalance: 'CREDIT',
          },
          {
            id: chartIds.destination,
            code: `${tag}-destination`,
            name: 'Financial hold test capture destination',
            accountType: 'REVENUE',
            normalBalance: 'CREDIT',
          },
          {
            id: chartIds.funding,
            code: `${tag}-funding`,
            name: 'Financial hold test funding source',
            accountType: 'ASSETS',
            normalBalance: 'DEBIT',
          },
        ]);

        await tx.insert(schema.systemAccountDefinitions).values([
          {
            id: definitionIds.destination,
            code: `${tag}-dest-def`,
            name: 'Financial hold capture destination definition',
            chartAccountId: chartIds.destination,
            accountPurpose: 'SYSTEM_REVENUE',
            allowNegativeBalance: true,
            isActive: true,
          },
          {
            id: definitionIds.funding,
            code: `${tag}-funding-def`,
            name: 'Financial hold funding source definition',
            chartAccountId: chartIds.funding,
            accountPurpose: 'SYSTEM_CASH',
            allowNegativeBalance: true,
            isActive: true,
          },
        ]);

        await tx.insert(schema.ledgerAccounts).values([
          {
            id: accountIds.walletA,
            chartAccountId: chartIds.walletA,
            ownerType: 'CUSTOMER',
            accountPurpose: 'SPENDABLE_WALLET',
            walletId: randomUUID(),
            currency: currencyCode,
            status: 'ACTIVE',
          },
          {
            id: accountIds.walletB,
            chartAccountId: chartIds.walletB,
            ownerType: 'CUSTOMER',
            accountPurpose: 'SPENDABLE_WALLET',
            walletId: randomUUID(),
            currency: currencyCode,
            status: 'ACTIVE',
          },
          {
            id: accountIds.destination,
            chartAccountId: chartIds.destination,
            ownerType: 'SYSTEM',
            accountPurpose: 'SYSTEM_REVENUE',
            systemAccountDefinitionId: definitionIds.destination,
            currency: currencyCode,
            status: 'ACTIVE',
          },
          {
            id: accountIds.funding,
            chartAccountId: chartIds.funding,
            ownerType: 'SYSTEM',
            accountPurpose: 'SYSTEM_CASH',
            systemAccountDefinitionId: definitionIds.funding,
            currency: currencyCode,
            status: 'ACTIVE',
          },
        ]);

        // Seed opening balances through real posted journals so projections and
        // immutable ledger entries agree. This keeps reconciliation able to detect
        // genuine projection mismatches.
        const openingJournal = async (
          accountId: string,
          amount: bigint,
          reference: string,
        ) => {
          const journalId = randomUUID();
          const now = new Date();
          await tx.insert(schema.journalTransactions).values({
            id: journalId,
            reference: `JTO-${randomUUID().slice(0, 30)}`,
            sourceModule: 'financial-hold-test-fixture',
            sourceReference: reference,
            postingPurpose: 'OPENING_BALANCE_FIXTURE',
            status: 'POSTED',
            transactionType: 'DEPOSIT',
            description:
              'Opening balance fixture for financial hold reconciliation tests',
            currency: currencyCode,
            postedAt: now,
            createdAt: now,
          });
          await tx.insert(schema.ledgerEntries).values([
            {
              id: randomUUID(),
              journalTransactionId: journalId,
              ledgerAccountId: accountId,
              entryType: 'CREDIT',
              amount,
              currency: currencyCode,
              sequenceNumber: 1,
              createdAt: now,
            },
            {
              id: randomUUID(),
              journalTransactionId: journalId,
              ledgerAccountId: accountIds.funding,
              entryType: 'DEBIT',
              amount,
              currency: currencyCode,
              sequenceNumber: 2,
              createdAt: now,
            },
          ]);
        };

        await openingJournal(accountIds.walletA, 1_000_000n, `${tag}-open-a`);
        await openingJournal(accountIds.walletB, 1_000_000n, `${tag}-open-b`);

        await tx.insert(schema.ledgerAccountBalances).values([
          {
            ledgerAccountId: accountIds.walletA,
            totalDebits: '0',
            totalCredits: '1000000',
            postedBalance: '1000000',
            heldAmount: '0',
            version: 0n,
          },
          {
            ledgerAccountId: accountIds.walletB,
            totalDebits: '0',
            totalCredits: '1000000',
            postedBalance: '1000000',
            heldAmount: '0',
            version: 0n,
          },
          {
            ledgerAccountId: accountIds.destination,
            totalDebits: '0',
            totalCredits: '0',
            postedBalance: '0',
            heldAmount: '0',
            version: 0n,
          },
          {
            ledgerAccountId: accountIds.funding,
            totalDebits: '2000000',
            totalCredits: '0',
            postedBalance: '2000000',
            heldAmount: '0',
            version: 0n,
          },
        ]);
      });
      break;
    } catch (error) {
      if (attempt < MAX_CURRENCY_ATTEMPTS && isCurrencyCodeConflict(error)) {
        currencyCode = randomCurrencyCode();
        continue;
      }
      throw error;
    }
  }

  const allAccountIds = Object.values(accountIds);
  const allChartIds = Object.values(chartIds);
  const allDefinitionIds = Object.values(definitionIds);

  return {
    currencyCode,
    walletAId: accountIds.walletA,
    walletBId: accountIds.walletB,
    captureDestinationId: accountIds.destination,
    accountIds: allAccountIds,
    chartIds: allChartIds,
    systemDefinitionIds: allDefinitionIds,
    cleanup: async () => {
      await withFinancialRecordCleanup(pool, async (client) => {
        await client.query(
          `DELETE FROM hold_operations WHERE hold_id IN (
             SELECT id FROM financial_holds WHERE ledger_account_id = ANY($1::uuid[])
           )`,
          [allAccountIds],
        );
        await client.query(
          `DELETE FROM financial_holds WHERE ledger_account_id = ANY($1::uuid[])`,
          [allAccountIds],
        );
        await client.query(`DELETE FROM ledger_entries WHERE currency = $1`, [
          currencyCode,
        ]);
        await client.query(
          `DELETE FROM journal_transactions WHERE currency = $1`,
          [currencyCode],
        );
        await client.query(
          `DELETE FROM ledger_account_balances WHERE ledger_account_id = ANY($1::uuid[])`,
          [allAccountIds],
        );
        await client.query(
          `DELETE FROM ledger_accounts WHERE id = ANY($1::uuid[])`,
          [allAccountIds],
        );
        await client.query(
          `DELETE FROM "system-account-definitions" WHERE id = ANY($1::uuid[])`,
          [allDefinitionIds],
        );
        await client.query(
          `DELETE FROM chart_of_accounts WHERE id = ANY($1::uuid[])`,
          [allChartIds],
        );
        await client.query(`DELETE FROM currencies WHERE code = $1`, [
          currencyCode,
        ]);
      });
    },
  };
}

export function hashRequest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function placeHoldRequest(
  fixture: FinancialHoldFixture,
  ledgerAccountId: string,
  overrides: Partial<PlaceHoldRequest> = {},
): PlaceHoldRequest {
  const reference = overrides.reference ?? randomUUID();
  const request: PlaceHoldRequest = {
    ledgerAccountId,
    amount: 1_000n,
    currency: fixture.currencyCode,
    expiresAt: null,
    reference,
    reason: 'Financial hold concurrency test',
    sourceModule: 'financial-hold-integration-test',
    sourceReference: reference,
    idempotencyScopeId: randomUUID(),
    idempotencyKey: randomUUID(),
    requestHash: hashRequest(reference),
    actor: { type: 'SYSTEM', id: null },
    ...overrides,
  };

  return {
    ...request,
    requestHash: overrides.requestHash ?? hashRequest(reference),
  };
}

export function captureHoldRequest(
  fixture: FinancialHoldFixture,
  holdId: string,
  overrides: Partial<CaptureHoldRequest> = {},
): CaptureHoldRequest {
  const reference = overrides.reference ?? randomUUID();
  const request: CaptureHoldRequest = {
    holdId,
    destinationLedgerAccountId: fixture.captureDestinationId,
    amount: 1_000n,
    reference,
    reason: 'Financial hold capture integration test',
    idempotencyScopeId: randomUUID(),
    idempotencyKey: randomUUID(),
    requestHash: hashRequest(reference),
    actor: { type: 'SYSTEM', id: null },
    ...overrides,
  };

  return {
    ...request,
    requestHash: overrides.requestHash ?? hashRequest(reference),
  };
}

export function releaseHoldRequest(
  holdId: string,
  overrides: Partial<ReleaseHoldRequest> = {},
): ReleaseHoldRequest {
  const reference = overrides.reference ?? randomUUID();
  const request: ReleaseHoldRequest = {
    holdId,
    amount: 1_000n,
    reference,
    reason: 'Financial hold release integration test',
    idempotencyScopeId: randomUUID(),
    idempotencyKey: randomUUID(),
    requestHash: hashRequest(reference),
    actor: { type: 'SYSTEM', id: null },
    ...overrides,
  };

  return {
    ...request,
    requestHash: overrides.requestHash ?? hashRequest(reference),
  };
}

export function expireHoldRequest(
  holdId: string,
  overrides: Partial<ExpireHoldRequest> = {},
): ExpireHoldRequest {
  const reference = overrides.reference ?? `EXPIRE-TEST-${randomUUID()}`;
  const request: ExpireHoldRequest = {
    holdId,
    reference,
    reason: 'Financial hold expiry integration test',
    idempotencyScopeId: randomUUID(),
    idempotencyKey: randomUUID(),
    requestHash: hashRequest(reference),
    actor: { type: 'SYSTEM', id: null },
    ...overrides,
  };

  return {
    ...request,
    requestHash: overrides.requestHash ?? hashRequest(reference),
  };
}

export interface PersistedHold {
  id: string;
  ledgerAccountId: string;
  currency: string;
  amount: bigint;
  capturedAmount: bigint;
  releasedAmount: bigint;
  status: string;
  terminalReason: string | null;
  expiresAt: Date | null;
  reference: string;
}

export interface PersistedHoldOperation {
  id: string;
  holdId: string;
  operationType: string;
  amount: bigint;
  sequenceNumber: number;
  journalTransactionId: string | null;
  resultingStatus: string;
  requestHash: string;
  idempotencyScopeId: string;
  idempotencyKey: string;
}

export async function readHoldsForScope(
  pool: Pool,
  idempotencyScopeId: string,
): Promise<PersistedHold[]> {
  const { rows } = await pool.query(
    `SELECT h.id, h.ledger_account_id, h.currency, h.amount, h.captured_amount,
            h.released_amount, h.status, h.terminal_reason, h.expires_at, h.reference
     FROM financial_holds AS h
     INNER JOIN hold_operations AS o ON o.hold_id = h.id
     WHERE o.idempotency_scope_id = $1 AND o.operation_type = 'PLACE'`,
    [idempotencyScopeId],
  );

  return rows.map(mapHoldRow);
}

export async function readHoldByReference(
  pool: Pool,
  reference: string,
): Promise<PersistedHold | undefined> {
  const { rows } = await pool.query(
    `SELECT id, ledger_account_id, currency, amount, captured_amount,
            released_amount, status, terminal_reason, expires_at, reference
     FROM financial_holds WHERE reference = $1`,
    [reference],
  );

  return rows[0] ? mapHoldRow(rows[0]) : undefined;
}

export async function readHoldById(
  pool: Pool,
  holdId: string,
): Promise<PersistedHold | undefined> {
  const { rows } = await pool.query(
    `SELECT id, ledger_account_id, currency, amount, captured_amount,
            released_amount, status, terminal_reason, expires_at, reference
     FROM financial_holds WHERE id = $1`,
    [holdId],
  );

  return rows[0] ? mapHoldRow(rows[0]) : undefined;
}

function mapHoldRow(row: Record<string, unknown>): PersistedHold {
  return {
    id: row.id as string,
    ledgerAccountId: row.ledger_account_id as string,
    currency: row.currency as string,
    amount: BigInt(row.amount as string),
    capturedAmount: BigInt(row.captured_amount as string),
    releasedAmount: BigInt(row.released_amount as string),
    status: row.status as string,
    terminalReason: (row.terminal_reason as string | null) ?? null,
    expiresAt: (row.expires_at as Date | null) ?? null,
    reference: row.reference as string,
  };
}

export async function readPlaceOperation(
  pool: Pool,
  idempotencyScopeId: string,
  idempotencyKey: string,
): Promise<{ id: string; holdId: string; requestHash: string } | undefined> {
  const operation = await readOperation(
    pool,
    idempotencyScopeId,
    idempotencyKey,
    'PLACE',
  );

  return operation
    ? {
        id: operation.id,
        holdId: operation.holdId,
        requestHash: operation.requestHash,
      }
    : undefined;
}

export async function readOperation(
  pool: Pool,
  idempotencyScopeId: string,
  idempotencyKey: string,
  operationType: 'PLACE' | 'CAPTURE' | 'RELEASE' | 'EXPIRE',
): Promise<PersistedHoldOperation | undefined> {
  const { rows } = await pool.query(
    `SELECT id, hold_id, operation_type, amount, sequence_number,
            journal_transaction_id, resulting_status, request_hash,
            idempotency_scope_id, idempotency_key
     FROM hold_operations
     WHERE idempotency_scope_id = $1
       AND operation_type = $2
       AND idempotency_key = $3`,
    [idempotencyScopeId, operationType, idempotencyKey],
  );

  const row = rows[0];
  return row
    ? {
        id: row.id,
        holdId: row.hold_id,
        operationType: row.operation_type,
        amount: BigInt(row.amount),
        sequenceNumber: row.sequence_number,
        journalTransactionId: row.journal_transaction_id,
        resultingStatus: row.resulting_status,
        requestHash: row.request_hash,
        idempotencyScopeId: row.idempotency_scope_id,
        idempotencyKey: row.idempotency_key,
      }
    : undefined;
}

export async function countPlaceOperations(
  pool: Pool,
  idempotencyScopeId: string,
  idempotencyKey: string,
): Promise<number> {
  return countOperations(pool, idempotencyScopeId, idempotencyKey, 'PLACE');
}

export async function countOperations(
  pool: Pool,
  idempotencyScopeId: string,
  idempotencyKey: string,
  operationType: 'PLACE' | 'CAPTURE' | 'RELEASE' | 'EXPIRE',
): Promise<number> {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS count
     FROM hold_operations
     WHERE idempotency_scope_id = $1
       AND operation_type = $2
       AND idempotency_key = $3`,
    [idempotencyScopeId, operationType, idempotencyKey],
  );

  return rows[0].count;
}

export async function readHoldOperations(
  pool: Pool,
  holdId: string,
): Promise<PersistedHoldOperation[]> {
  const { rows } = await pool.query(
    `SELECT id, hold_id, operation_type, amount, sequence_number,
            journal_transaction_id, resulting_status, request_hash,
            idempotency_scope_id, idempotency_key
     FROM hold_operations
     WHERE hold_id = $1
     ORDER BY sequence_number`,
    [holdId],
  );

  return rows.map((row) => ({
    id: row.id,
    holdId: row.hold_id,
    operationType: row.operation_type,
    amount: BigInt(row.amount),
    sequenceNumber: row.sequence_number,
    journalTransactionId: row.journal_transaction_id,
    resultingStatus: row.resulting_status,
    requestHash: row.request_hash,
    idempotencyScopeId: row.idempotency_scope_id,
    idempotencyKey: row.idempotency_key,
  }));
}

export async function readJournalById(
  pool: Pool,
  journalId: string,
): Promise<
  | {
      id: string;
      status: string;
      currency: string;
      sourceModule: string;
      sourceReference: string;
      postingPurpose: string;
      entries: Array<{
        ledgerAccountId: string;
        entryType: string;
        amount: bigint;
      }>;
    }
  | undefined
> {
  const journalResult = await pool.query(
    `SELECT id, status, currency, source_module, source_reference, posting_purpose
     FROM journal_transactions WHERE id = $1`,
    [journalId],
  );

  const journal = journalResult.rows[0];
  if (!journal) return undefined;

  const entriesResult = await pool.query(
    `SELECT ledger_account_id, entry_type, amount
     FROM ledger_entries WHERE journal_transaction_id = $1
     ORDER BY sequence_number`,
    [journalId],
  );

  return {
    id: journal.id,
    status: journal.status,
    currency: journal.currency,
    sourceModule: journal.source_module,
    sourceReference: journal.source_reference,
    postingPurpose: journal.posting_purpose,
    entries: entriesResult.rows.map((entry) => ({
      ledgerAccountId: entry.ledger_account_id,
      entryType: entry.entry_type,
      amount: BigInt(entry.amount),
    })),
  };
}

export async function countJournalsForSourceModule(
  pool: Pool,
  sourceModule: string,
  currency?: string,
): Promise<number> {
  // Suites run against a shared test database, so hold suites scope journal
  // counts to their own randomly generated currency.
  const { rows } = currency
    ? await pool.query(
        `SELECT count(*)::int AS count
         FROM journal_transactions
         WHERE source_module = $1 AND currency = $2`,
        [sourceModule, currency],
      )
    : await pool.query(
        `SELECT count(*)::int AS count
         FROM journal_transactions WHERE source_module = $1`,
        [sourceModule],
      );

  return rows[0].count;
}

export async function setHoldExpiry(
  pool: Pool,
  holdId: string,
  expiresAt: Date,
): Promise<void> {
  await pool.query(`UPDATE financial_holds SET expires_at = $2 WHERE id = $1`, [
    holdId,
    expiresAt,
  ]);
}

/**
 * Makes an existing hold due for expiry using database time.
 *
 * `financial_holds_expiry_after_creation_check` requires `expires_at` to be
 * later than `created_at`, so the creation timestamp is backdated too. This
 * mirrors a hold that was genuinely created in the past with a valid future
 * expiry that has since elapsed.
 */
export async function forceHoldExpiry(
  pool: Pool,
  holdId: string,
): Promise<void> {
  await pool.query(
    `UPDATE financial_holds
     SET created_at = clock_timestamp() - interval '2 minutes',
         expires_at = clock_timestamp() - interval '1 minute',
         updated_at = clock_timestamp()
     WHERE id = $1`,
    [holdId],
  );
}
