import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { TEST_DATABASE_URL } from './ledger-test-support.js';
import {
  captureHoldRequest,
  createFinancialHoldFixture,
  createFinancialHoldServices,
  expireHoldRequest,
  forceHoldExpiry,
  placeHoldRequest,
  releaseHoldRequest,
  type FinancialHoldFixture,
  type FinancialHoldServices,
} from './financial-hold-test-support.js';

const TEST_TIMEOUT = 180_000;

interface JournalEntry {
  idx: number;
  tag: string;
}

const journal = JSON.parse(
  readFileSync(join('drizzle', 'meta', '_journal.json'), 'utf8'),
) as { entries: JournalEntry[] };

function databaseUrl(base: URL, databaseName: string): string {
  const url = new URL(base.toString());
  url.pathname = `/${databaseName}`;
  return url.toString();
}

async function enumLabels(pool: Pool, type: string): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT e.enumlabel
     FROM pg_enum e
     JOIN pg_type t ON t.oid = e.enumtypid
     WHERE t.typname = $1
     ORDER BY e.enumsortorder`,
    [type],
  );
  return rows.map((row) => row.enumlabel as string);
}

async function constraintDefinition(
  pool: Pool,
  table: string,
  constraint: string,
): Promise<string | undefined> {
  const { rows } = await pool.query(
    `SELECT pg_get_constraintdef(c.oid) AS definition
     FROM pg_constraint c
     JOIN pg_class t ON t.oid = c.conrelid
     WHERE t.relname = $1 AND c.conname = $2`,
    [table, constraint],
  );
  return rows[0]?.definition as string | undefined;
}

async function readHold(pool: Pool, holdId: string) {
  const { rows } = await pool.query(
    `SELECT status,
            terminal_reason::text AS terminal_reason,
            amount::text AS amount,
            captured_amount::text AS captured_amount,
            released_amount::text AS released_amount
     FROM financial_holds
     WHERE id = $1`,
    [holdId],
  );
  return rows[0] as
    | {
        status: string;
        terminal_reason: string | null;
        amount: string;
        captured_amount: string;
        released_amount: string;
      }
    | undefined;
}

/**
 * Applies one migration file exactly as Drizzle does: every statement between
 * `--> statement-breakpoint` markers runs inside one transaction. This lets the
 * legacy scenarios bypass migration 0027 deliberately and then apply the real
 * 0030 file.
 */
async function applyMigrationFile(pool: Pool, tag: string): Promise<void> {
  const sql = readFileSync(join('drizzle', `${tag}.sql`), 'utf8');
  const statements = sql
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const statement of statements) {
      await client.query(statement);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function applyThrough(pool: Pool, maxIdx: number): Promise<void> {
  const entries = journal.entries
    .filter((entry) => entry.idx <= maxIdx)
    .sort((a, b) => a.idx - b.idx);
  for (const entry of entries) {
    await applyMigrationFile(pool, entry.tag);
  }
}

const LEGACY_SETUP_MIGRATIONS = [
  '0028_immutable_posted_financial_records',
  '0029_financial_holds_require_spendable_wallet',
];

/**
 * Brings a disposable database to the legacy shape this migration must
 * converge: migrations up to 0026, the original enum still carrying
 * MIXED_CAPTURE_RELEASE, then 0028/0029. Migration 0027 is skipped on purpose so
 * the pre-0030 data can still contain the legacy terminal states.
 */
async function prepareLegacyDatabase(pool: Pool): Promise<void> {
  await applyThrough(pool, 26);
  for (const tag of LEGACY_SETUP_MIGRATIONS) {
    await applyMigrationFile(pool, tag);
  }
  // Simulates a database whose original 0026 enum contained the mixed value.
  await pool.query(
    `ALTER TYPE public.financial_hold_terminal_reason
     ADD VALUE IF NOT EXISTS 'MIXED_CAPTURE_RELEASE'`,
  );
  // The original constraints did not permit these legacy terminal shapes.
  await pool.query(
    `ALTER TABLE financial_holds
     DROP CONSTRAINT IF EXISTS financial_holds_status_amount_consistency_check`,
  );
  await pool.query(
    `ALTER TABLE financial_holds
     DROP CONSTRAINT IF EXISTS financial_holds_terminal_reason_consistency_check`,
  );
}

interface LegacyHolds {
  fixture: FinancialHoldFixture;
  services: FinancialHoldServices;
  expiredWithCapture: string;
  releasedWithCapture: string;
  mixedTerminal: string;
  captureOperationId: string;
}

async function seedLegacyHolds(pool: Pool): Promise<LegacyHolds> {
  const fixture = await createFinancialHoldFixture(pool);
  const services = createFinancialHoldServices(pool);

  const place = (overrides: { amount: bigint; expiresAt?: Date }) =>
    services.service.placeHold(
      placeHoldRequest(fixture, fixture.walletAId, {
        reference: randomUUID(),
        ...overrides,
      }),
    );

  const capture = (holdId: string, amount: bigint) =>
    services.service.captureHold(
      captureHoldRequest(fixture, holdId, { amount }),
    );

  const release = (holdId: string, amount: bigint) =>
    services.service.releaseHold(
      releaseHoldRequest(holdId, { amount }),
    );

  // EXPIRED-with-capture: a partial capture followed by expiry. Under Design B
  // the current service legitimately produces SETTLED; the legacy database is
  // then rewritten to the EXPIRED shape this migration must normalize.
  const expired = await place({
    amount: 1_000n,
    expiresAt: new Date(Date.now() + 60_000),
  });
  await capture(expired.holdId, 400n);
  await forceHoldExpiry(pool, expired.holdId);
  await services.service.expireHold(expireHoldRequest(expired.holdId));

  // RELEASED-with-capture: partial capture followed by full release.
  const released = await place({ amount: 1_000n });
  await capture(released.holdId, 300n);
  await release(released.holdId, 700n);

  // MIXED_CAPTURE_RELEASE: partial capture followed by release.
  const mixed = await place({ amount: 1_000n });
  await capture(mixed.holdId, 200n);
  await release(mixed.holdId, 800n);

  await pool.query(
    `UPDATE financial_holds
     SET status = 'EXPIRED', terminal_reason = 'EXPIRED'
     WHERE id = $1`,
    [expired.holdId],
  );
  await pool.query(
    `UPDATE financial_holds
     SET status = 'RELEASED', terminal_reason = 'RELEASED'
     WHERE id = $1`,
    [released.holdId],
  );
  await pool.query(
    `UPDATE financial_holds
     SET terminal_reason = 'MIXED_CAPTURE_RELEASE'
     WHERE id = $1`,
    [mixed.holdId],
  );

  const { rows } = await pool.query(
    `SELECT id FROM hold_operations
     WHERE hold_id = $1 AND operation_type = 'CAPTURE'`,
    [expired.holdId],
  );
  const captureOperationId = rows[0].id as string;

  // A CAPTURE that leaves a remainder must record ACTIVE. The legacy database
  // stored the wrong terminal outcome, which 0030 must deterministically fix.
  await pool.query(
    `ALTER TABLE hold_operations
     DISABLE TRIGGER hold_operations_immutable`,
  );
  try {
    await pool.query(
      `UPDATE hold_operations
       SET resulting_status = 'SETTLED'
       WHERE id = $1`,
      [captureOperationId],
    );
  } finally {
    await pool.query(
      `ALTER TABLE hold_operations
       ENABLE TRIGGER hold_operations_immutable`,
    );
  }

  return {
    fixture,
    services,
    expiredWithCapture: expired.holdId,
    releasedWithCapture: released.holdId,
    mixedTerminal: mixed.holdId,
    captureOperationId,
  };
}

describe.skipIf(!TEST_DATABASE_URL)(
  'Financial Hold migration 0030 convergence (disposable databases)',
  () => {
    let admin: Pool;

    beforeAll(async () => {
      const base = new URL(TEST_DATABASE_URL!);
      admin = new Pool({
        connectionString: databaseUrl(base, 'postgres'),
        max: 2,
      });
    }, TEST_TIMEOUT);

    afterAll(async () => {
      await admin?.end().catch(() => undefined);
    });

    async function withDisposableDatabase(
      prefix: string,
      fn: (pool: Pool) => Promise<void>,
    ): Promise<void> {
      const base = new URL(TEST_DATABASE_URL!);
      const databaseName =
        `${prefix}_` + randomUUID().replace(/-/g, '').slice(0, 10);
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      const pool = new Pool({
        connectionString: databaseUrl(base, databaseName),
        max: 10,
      });
      try {
        await fn(pool);
      } finally {
        await pool.end().catch(() => undefined);
        await admin
          .query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`)
          .catch(() => undefined);
      }
    }

    it(
      'fresh replay applies the current 0030 file and enforces Design B constraints',
      async () => {
        await withDisposableDatabase('tmp_pl_mig_fresh', async (pool) => {
          await migrate(drizzle(pool), { migrationsFolder: 'drizzle' });

          const applied = await pool.query(
            `SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`,
          );
          expect(applied.rows[0].count).toBe(journal.entries.length);
          expect(journal.entries).toHaveLength(31);

          expect(
            await enumLabels(pool, 'financial_hold_terminal_reason'),
          ).toEqual(['SETTLED', 'RELEASED', 'EXPIRED']);
          expect(
            await enumLabels(pool, 'financial_hold_status'),
          ).toEqual(['ACTIVE', 'SETTLED', 'RELEASED', 'EXPIRED']);

          const columns = await pool.query(
            `SELECT table_name, column_name
             FROM information_schema.columns
             WHERE table_schema = 'public'
               AND ((table_name = 'financial_holds' AND column_name = 'terminal_reason')
                 OR (table_name = 'hold_operations' AND column_name = 'resulting_status'))
             ORDER BY table_name`,
          );
          expect(columns.rows).toEqual([
            { table_name: 'financial_holds', column_name: 'terminal_reason' },
            { table_name: 'hold_operations', column_name: 'resulting_status' },
          ]);

          const statusConstraint = await constraintDefinition(
            pool,
            'financial_holds',
            'financial_holds_status_amount_consistency_check',
          );
          expect(statusConstraint).toBeDefined();
          expect(statusConstraint).toMatch(
            /EXPIRED.*captured_amount = 0.*released_amount > 0/s,
          );
          expect(statusConstraint).not.toMatch(
            /EXPIRED.*released_amount >= 0/s,
          );

          const triggers = await pool.query(
            `SELECT t.tgname, t.tgenabled
             FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
               AND t.tgname = ANY($1::text[])
               AND NOT t.tgisinternal`,
            [
              [
                'financial_holds_account_purpose_check',
                'ledger_accounts_hold_compatibility_check',
                'hold_operations_immutable',
                'journal_transactions_immutable_when_posted',
                'ledger_entries_immutable',
              ],
            ],
          );
          expect(triggers.rows).toHaveLength(5);
          expect(
            triggers.rows.every((row) => row.tgenabled === 'O'),
          ).toBe(true);
        });
      },
      TEST_TIMEOUT,
    );

    it(
      'converges legacy EXPIRED/RELEASED/MIXED holds and corrects resulting_status',
      async () => {
        await withDisposableDatabase('tmp_pl_mig_legacy', async (pool) => {
          await prepareLegacyDatabase(pool);
          const legacy = await seedLegacyHolds(pool);

          await applyMigrationFile(
            pool,
            '0030_financial_hold_recovery_convergence',
          );

          expect(await readHold(pool, legacy.expiredWithCapture)).toEqual({
            status: 'SETTLED',
            terminal_reason: 'SETTLED',
            amount: '1000',
            captured_amount: '400',
            released_amount: '600',
          });
          expect(await readHold(pool, legacy.releasedWithCapture)).toEqual({
            status: 'SETTLED',
            terminal_reason: 'SETTLED',
            amount: '1000',
            captured_amount: '300',
            released_amount: '700',
          });
          expect(await readHold(pool, legacy.mixedTerminal)).toEqual({
            status: 'SETTLED',
            terminal_reason: 'SETTLED',
            amount: '1000',
            captured_amount: '200',
            released_amount: '800',
          });

          const corrected = await pool.query(
            `SELECT resulting_status::text AS status
             FROM hold_operations WHERE id = $1`,
            [legacy.captureOperationId],
          );
          expect(corrected.rows[0].status).toBe('ACTIVE');

          expect(
            await enumLabels(pool, 'financial_hold_terminal_reason'),
          ).toEqual(['SETTLED', 'RELEASED', 'EXPIRED']);

          const triggers = await pool.query(
            `SELECT tgenabled
             FROM pg_trigger
             WHERE tgname = 'hold_operations_immutable'
               AND NOT tgisinternal`,
          );
          expect(triggers.rows).toEqual([{ tgenabled: 'O' }]);

          // The tightened constraint now rejects the legacy shape that 0030
          // normalized away.
          await expect(
            pool.query(
              `UPDATE financial_holds
               SET status = 'EXPIRED', terminal_reason = 'EXPIRED'
               WHERE id = $1`,
              [legacy.expiredWithCapture],
            ),
          ).rejects.toThrow(
            /financial_holds_status_amount_consistency_check/,
          );
        });
      },
      TEST_TIMEOUT,
    );

    it(
      'halts without changing data when legacy history is ambiguous',
      async () => {
        await withDisposableDatabase('tmp_pl_mig_ambiguous', async (pool) => {
          await prepareLegacyDatabase(pool);
          const fixture = await createFinancialHoldFixture(pool);
          const services = createFinancialHoldServices(pool);

          const placed = await services.service.placeHold(
            placeHoldRequest(fixture, fixture.walletAId, {
              amount: 1_000n,
              reference: randomUUID(),
            }),
          );
          await services.service.captureHold(
            captureHoldRequest(fixture, placed.holdId, { amount: 300n }),
          );
          await services.service.releaseHold(
            releaseHoldRequest(placed.holdId, { amount: 700n }),
          );

          // Released amount no longer matches the immutable operation history.
          await pool.query(
            `UPDATE financial_holds
             SET status = 'RELEASED',
                 terminal_reason = 'RELEASED',
                 released_amount = 600
             WHERE id = $1`,
            [placed.holdId],
          );

          await expect(
            applyMigrationFile(
              pool,
              '0030_financial_hold_recovery_convergence',
            ),
          ).rejects.toThrow(/Ambiguous hold history/);

          // The failed migration rolled back: the ambiguous row is untouched.
          expect(await readHold(pool, placed.holdId)).toEqual({
            status: 'RELEASED',
            terminal_reason: 'RELEASED',
            amount: '1000',
            captured_amount: '300',
            released_amount: '600',
          });
        });
      },
      TEST_TIMEOUT,
    );
  },
);
