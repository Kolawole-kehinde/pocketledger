import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL } from './ledger-test-support.js';
import { createFinancialHoldFixture } from './financial-hold-test-support.js';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

const shouldRun = !!TEST_DATABASE_URL;

type PgClient = import('pg').PoolClient;

async function waitForBlockedBy(opts: {
  observer: Pool;
  blockedPid: number;
  blockingPid: number;
  timeoutMs?: number;
}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { rows } = await opts.observer.query(
      `SELECT pg_blocking_pids($1) AS blockers,
              state, wait_event_type, wait_event, query
       FROM pg_stat_activity
       WHERE pid = $1`,
      [opts.blockedPid],
    );
    const row = rows[0] as
      | {
          blockers: number[];
          state: string;
          wait_event_type: string | null;
          wait_event: string | null;
          query: string;
        }
      | undefined;
    const blockers: number[] = Array.isArray(row?.blockers) ? row!.blockers : [];
    if (blockers.includes(opts.blockingPid)) return;
    if (blockers.length > 0 && row?.wait_event_type === 'Lock') {
      if (blockers.includes(opts.blockingPid)) return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  const diag = await opts.observer.query(
    `SELECT pid, state, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers, left(query, 160) AS query
     FROM pg_stat_activity WHERE pid = ANY($1::int[])`,
    [[opts.blockedPid, opts.blockingPid]],
  );
  throw new Error(
    `Timed out waiting for pid ${opts.blockedPid} to be blocked by ${opts.blockingPid}. Diagnostics: ${JSON.stringify(diag.rows)}`,
  );
}

async function getPid(client: PgClient): Promise<number> {
  const { rows } = await client.query('SELECT pg_backend_pid() AS pid');
  return Number(rows[0].pid);
}

// Runs on isolated disposable DB migrated to latest worktree migrations (includes 0030)
// so reverse compatibility trigger behavior is verified without touching pocketledger_test_db.
describe.skipIf(!shouldRun)('Financial Hold account compatibility concurrency (disposable migrated DB)', () => {
  let adminPool: Pool;
  let pool: Pool;
  let dbName: string;

  beforeAll(async () => {
    const base = new URL(TEST_DATABASE_URL!);
    const adminUrl = new URL(base.toString());
    adminUrl.pathname = '/postgres';
    adminPool = new Pool({ connectionString: adminUrl.toString() });

    // Safety: confirm admin connection is not the shared test DB.
    const adminCheck = await adminPool.query('SELECT current_database() AS db');
    expect(adminCheck.rows[0].db).toBe('postgres');

    dbName = 'tmp_pl_acctcompat_' + randomUUID().replace(/-/g, '').slice(0, 8);
    await adminPool.query('CREATE DATABASE ' + dbName);

    const dbUrl = new URL(base.toString());
    dbUrl.pathname = '/' + dbName;
    pool = new Pool({ connectionString: dbUrl.toString(), max: 10 });

    // Safety: verify target disposable DB name before migrations.
    const check = await pool.query('SELECT current_database() AS db');
    expect(check.rows[0].db).toBe(dbName);
    expect(check.rows[0].db).not.toBe('pocketledger_test_db');

    await migrate(drizzle(pool), { migrationsFolder: 'drizzle' });
  }, 120000);

  afterAll(async () => {
    try {
      if (pool) await pool.end();
    } catch {}
    try {
      if (adminPool) {
        await adminPool
          .query('DROP DATABASE IF EXISTS ' + dbName + ' WITH (FORCE)')
          .catch(() => undefined);
        await adminPool.end();
      }
    } catch {}
  });

  it('rejects account compatibility update when hold creation wins first', async () => {
    const fixture = await createFinancialHoldFixture(pool);
    const clientA = await pool.connect();
    const clientB = await pool.connect();
    const pidA = await getPid(clientA);
    const pidB = await getPid(clientB);
    try {
      await clientA.query('BEGIN');
      await clientB.query('BEGIN');
      // A simulates hold-placement path: lock account row then insert hold (uncommitted).
      await clientA.query(
        'SELECT id FROM ledger_accounts WHERE id=$1 FOR SHARE',
        [fixture.walletAId],
      );
      await clientA.query(
        `INSERT INTO financial_holds (id, ledger_account_id, ledger_account_owner_type, currency, amount, captured_amount, released_amount, status, reference, source_module, source_reference, reason, created_at, updated_at)
         VALUES ($1,$2,'CUSTOMER',$3,1000,0,0,'ACTIVE',$4,'test',$5,'race',clock_timestamp(),clock_timestamp())`,
        [
          randomUUID(),
          fixture.walletAId,
          fixture.currencyCode,
          randomUUID(),
          randomUUID(),
        ],
      );

      // B attempts incompatible account update while A holds lock/uncommitted hold.
      // This must block on the row lock (B needs row lock; A holds FOR SHARE).
      const updatePromise = clientB
        .query(
          `UPDATE ledger_accounts SET account_purpose='LOCKED_SAVINGS' WHERE id=$1`,
          [fixture.walletAId],
        )
        .then(async (r) => {
          await clientB.query('COMMIT');
          return r;
        })
        .catch(async (e) => {
          await clientB.query('ROLLBACK').catch(() => undefined);
          throw e;
        });

      // Deterministic proof: B is actually blocked by A in PostgreSQL.
      await waitForBlockedBy({
        observer: pool,
        blockedPid: pidB,
        blockingPid: pidA,
        timeoutMs: 5000,
      });

      await clientA.query('COMMIT'); // commits hold; B should then see hold and fail trigger
      await expect(updatePromise).rejects.toThrow(
        /cannot change|financial holds exist|check_violation/i,
      );

      const account = await pool.query(
        `SELECT account_purpose FROM ledger_accounts WHERE id=$1`,
        [fixture.walletAId],
      );
      const holds = await pool.query(
        `SELECT count(*)::int AS c FROM financial_holds WHERE ledger_account_id=$1`,
        [fixture.walletAId],
      );
      expect(account.rows[0].account_purpose).toBe('SPENDABLE_WALLET');
      expect(Number(holds.rows[0].c)).toBe(1);
    } finally {
      await clientA.query('ROLLBACK').catch(() => undefined);
      await clientB.query('ROLLBACK').catch(() => undefined);
      clientA.release();
      clientB.release();
      await fixture.cleanup();
    }
  });

  it('rejects hold creation when account compatibility update wins first', async () => {
    const fixture = await createFinancialHoldFixture(pool);
    const clientA = await pool.connect();
    const clientB = await pool.connect();
    const pidA = await getPid(clientA);
    const pidB = await getPid(clientB);
    try {
      await clientA.query('BEGIN');
      await clientA.query(
        `SELECT id FROM ledger_accounts WHERE id=$1 FOR UPDATE`,
        [fixture.walletAId],
      );
      await clientA.query(
        `UPDATE ledger_accounts SET account_purpose='LOCKED_SAVINGS' WHERE id=$1`,
        [fixture.walletAId],
      );

      // B attempts to place a hold while A holds the account row lock and has
      // made the account incompatible (uncommitted). The hold trigger takes
      // FOR SHARE on the ledger account row and must block behind A.
      await clientB.query('BEGIN');
      const placePromise = clientB
        .query(
          `INSERT INTO financial_holds (id, ledger_account_id, ledger_account_owner_type, currency, amount, captured_amount, released_amount, status, reference, source_module, source_reference, reason, created_at, updated_at)
         VALUES ($1,$2,'CUSTOMER',$3,1000,0,0,'ACTIVE',$4,'test',$5,'race',clock_timestamp(),clock_timestamp())`,
          [
            randomUUID(),
            fixture.walletAId,
            fixture.currencyCode,
            randomUUID(),
            randomUUID(),
          ],
        )
        .then(async (r) => {
          await clientB.query('COMMIT');
          return r;
        })
        .catch(async (e) => {
          await clientB.query('ROLLBACK').catch(() => undefined);
          throw e;
        });

      // Deterministic proof: B is actually blocked by A.
      await waitForBlockedBy({
        observer: pool,
        blockedPid: pidB,
        blockingPid: pidA,
        timeoutMs: 5000,
      });

      await clientA.query('COMMIT'); // commits incompatible account; B should then fail hold trigger
      await expect(placePromise).rejects.toThrow(
        /SPENDABLE_WALLET|check_violation|customer|financial holds/i,
      );

      const holds = await pool.query(
        `SELECT count(*)::int AS c FROM financial_holds WHERE ledger_account_id=$1`,
        [fixture.walletAId],
      );
      const account = await pool.query(
        `SELECT account_purpose FROM ledger_accounts WHERE id=$1`,
        [fixture.walletAId],
      );
      expect(Number(holds.rows[0].c)).toBe(0);
      expect(account.rows[0].account_purpose).toBe('LOCKED_SAVINGS');
    } finally {
      await clientA.query('ROLLBACK').catch(() => undefined);
      await clientB.query('ROLLBACK').catch(() => undefined);
      clientA.release();
      clientB.release();
      await fixture.cleanup();
    }
  });
});
