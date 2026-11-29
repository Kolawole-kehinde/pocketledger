# Ledger integration test findings

## Environment / setup

- `pocketledger_test_db` was stale during the original investigation (migration `0024` recorded with older content). The dedicated test database was recreated with `pnpm db:migrate:test`; the application database was not touched.
- All integration suites use real PostgreSQL (`TEST_DATABASE_URL`) and per-test UUID-isolated fixtures with explicit cleanup (no truncation, no shared state).
- The test-only `BalanceRepository` subclass and its SQL-cast workaround have been **removed**. Every test now instantiates the production `BalanceRepository`, `BalanceService`, `JournalTransactionRepository` and `JournalTransactionService` through `createServices()` in `test/ledger-test-support.ts`.

## Defects — current status

### D-1 — Resolved: balance projection batch UPDATE failed with SQLSTATE 42804

- **Root cause:** `BalanceRepository.buildCase` interpolated primitive values as untyped parameters (`THEN $n`). PostgreSQL cannot infer the target type of a CASE branch from a text parameter, so `numeric`/`bigint` columns rejected the assignment.
- **Production fix:** `src/modules/ledger/repositories/balance.repository.ts` now casts each CASE branch to the type of the column being assigned: `::numeric` for `total_debits`/`total_credits`/`posted_balance`, `::bigint` for `version`, `::timestamptz` for `last_entry_at`. Amounts remain decimal strings until PostgreSQL casts them; no JavaScript `number` is used. `held_amount` and `updated_at` are not part of the CASE assignment (`updated_at` uses `now()`), and all checks/triggers are unchanged.
- **Evidence:** `test/ledger-repository.integration.spec.ts` batch-update, missing-row and large-precision tests pass against real PostgreSQL with the production repository. No subclass or override is involved.

### D-2 — Resolved: `system_account_definitions.allow_negative_balance` was not applied

- **Investigation correction:** the previous test changed definition index `1` (revenue) while posting to the cash account (definition index `0`), so it never configured the account it was testing. A corrected test against the cash definition reproduced the defect: the posting reached `POSTED` with `posted_balance = -1000`.
- **Root cause:** the flag was only validated as part of account-definition shape; neither `BalancePolicy` nor the posting path consulted it.
- **Production fix:** `JournalTransactionService` reads the authoritative flag for all SYSTEM accounts inside the posting transaction (`JournalTransactionRepository.findAllowNegativeBalanceByDefinitionIds`) and passes it in `BalanceAccountContext`. `BalancePolicy.validateAvailableBalance()` rejects a negative posted balance unless the flag is explicitly `true`; missing configuration fails closed via `validateAccountConfiguration()`. The customer spendable-wallet available-balance rule is unchanged and is evaluated in the same method against the same locked projection.
- **Trade-off:** enforcement is in the policy/service layer rather than a database trigger: the decision is visible, testable, and made under the already-held balance row lock. It adds one small SELECT per posting that touches SYSTEM accounts. A trigger would also cover direct SQL writes but would duplicate the policy and hide the decision from callers.

### D-3 — Resolved: duplicate posting surfaced a raw `23505`

- `JournalTransactionService.postJournalWithinTransaction()` now translates only `journal_transactions_source_operation_unique` violations into `DuplicateJournalPostingException` (`DUPLICATE_JOURNAL_POSTING`). The database constraint remains the concurrency-safe backstop; other SQLSTATEs are rethrown unchanged.

### D-4 — Resolved: error payload typo

- `BalanceAccountContextMissingException` now uses `message` instead of `mesage`; `BalanceProjectionMissingException` message typo (`projectiom`) also corrected. Tests updated.

### D-5 — Resolved: journal services were not wired into a Nest module

- `LedgerModule` now imports `DatabaseModule`, provides the journal repository/service, and exports `JournalTransactionService` for composition. `src/modules/ledger/test/ledger.module.spec.ts` verifies resolution.

## Verified behaviour (real PostgreSQL, production implementations only)

- **Repository (14 tests):** account lookup/locking, journal insert/status updates, unique/FK/check constraints, entry constraints, normal-balance lookup, projection creation/locking, batch CASE update with `held_amount` preservation, large values (`10^30`, `> 2^53` version) with exact precision, `last_entry_at`/`updated_at`, missing projection row, and DB trigger enforcement.
- **Journal posting (10 tests):** DRAFT→POSTED with persisted header/entries/balances; repeated-entry aggregation; validation of entry count, debit/credit presence, positive amounts, balance and mixed currencies; unknown accounts; FROZEN/CLOSED status rules; duplicate posting; system negative-balance policy in both directions.
- **Balance projection (8 tests):** normal-balance net deltas, totals, version increments, `last_entry_at`, held-funds preservation, customer available-balance protection, system held-funds trigger, missing authoritative context.
- **Atomicity (8 tests):** rollback after policy rejection, injected POSTED-transition failure, injected account/projection lock failures, missing projection row, validation failure after entry insert, duplicate posting, and trigger rejection of an inconsistent projection update.
- **Concurrency (6 tests):** same-account serialisation, disjoint-account independence, two concurrent over-spends (exactly one success), projection-row creation race, reversed entry ordering, external row-lock wait.
- **Refactor composition (8 tests):** supplied transaction commits/rolls back with the caller, multiple postings in one outer transaction, caller-local account visibility, duplicate translation in a composed transaction, pre-held account locks, and concurrency with a direct posting.
- **Policy/unit tests:** 8 ledger policy spec files plus the new module wiring test pass.

## Lock-order implications for Day 6 Financial Holds

`postJournalWithinTransaction()` currently acquires locks in this order:

1. ledger accounts (`FOR UPDATE`, sorted by id) — via `JournalTransactionRepository`;
2. journal header insert (unique source-operation constraint);
3. plain reads of chart-of-accounts and system-account definitions;
4. balance projection rows (`ensureBalanceRows` then `FOR UPDATE`, sorted by id) — via `BalanceRepository`;
5. projection UPDATE, then the journal status transition.

A hold workflow must not hold a balance projection row lock and then call `postJournalWithinTransaction()`: a concurrent plain posting holds the account lock first and then waits for the balance lock, which can deadlock (PostgreSQL aborts one transaction; rollback keeps data consistent, but the operation fails). Required order for composition is **hold/outer rows → ledger accounts → balance projections**. The new test where the caller pre-locks accounts demonstrates the safe pattern. Any CAPTURE workflow should also treat the source-operation uniqueness as idempotency: a duplicate capture must be handled as `DUPLICATE_JOURNAL_POSTING`.

## Not verified / caveats

- No network partition, process crash or PostgreSQL restart simulation; no advisory-lock or deadlock-retry testing beyond the reversed-order case.
- Ledger services are exported by `LedgerModule`, but `AppModule` has not been changed to import it (no ledger HTTP endpoint exists yet). Day 6 must import `LedgerModule` from the hold module to inject `JournalTransactionService`.
- `test/session.service.spec.ts` is an empty pre-existing file that fails suite collection; unrelated to ledger work and left unchanged. Two email-outbox lease tests were flaky in one full-suite run and passed when rerun; they do not import ledger code.
