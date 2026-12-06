import { sql } from 'drizzle-orm';

import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

import { financialHolds, financialHoldStatus } from './financial-holds.schema.js';
import { journalTransactions } from './journal-transactions.schema.js';

export const holdOperationType = pgEnum('hold_operation_type', [
  'PLACE',
  'CAPTURE',
  'RELEASE',
  'EXPIRE',
]);

export const holdActorType = pgEnum('hold_actor_type', [
  'USER',
  'ADMIN',
  'SYSTEM',
]);

export const holdOperations = pgTable(
  'hold_operations',
  {
    id: uuid('id').primaryKey(),

    holdId: uuid('hold_id').notNull(),

    currency: varchar('currency', { length: 3 }).notNull(),

    reference: varchar('reference', { length: 100 }).notNull(),

    operationType: holdOperationType('operation_type').notNull(),

    amount: bigint('amount', { mode: 'bigint' }).notNull(),

    sequenceNumber: integer('sequence_number').notNull(),

    journalTransactionId: uuid('journal_transaction_id'),

    // The hold status produced by this operation. Idempotent replays return
    // this stored outcome instead of the hold's later, possibly different,
    // status.
    resultingStatus: financialHoldStatus('resulting_status').notNull(),

    actorType: holdActorType('actor_type').notNull(),

    // USER and ADMIN actors require an identity.
    // SYSTEM actors do not use a user ID.
    actorId: uuid('actor_id'),

    idempotencyScopeId: uuid('idempotency_scope_id').notNull(),

    idempotencyKey: varchar('idempotency_key', { length: 255 }).notNull(),

    requestHash: varchar('request_hash', { length: 64 }).notNull(),

    reason: text('reason').notNull(),

    metadata: jsonb('metadata'),

    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'hold_operations_hold_currency_fk',
      columns: [table.holdId, table.currency],
      foreignColumns: [financialHolds.id, financialHolds.currency],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),

    // Capture operations must reference a journal in the hold's currency.
    // PLACE, RELEASE and EXPIRE must not reference a journal.
    foreignKey({
      name: 'hold_operations_journal_currency_fk',
      columns: [table.journalTransactionId, table.currency],
      foreignColumns: [journalTransactions.id, journalTransactions.currency],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),

    unique('hold_operations_reference_unique').on(table.reference),

    unique('hold_operations_hold_sequence_unique').on(
      table.holdId,
      table.sequenceNumber,
    ),

    // An idempotency key is unique within its scope and operation type.
    unique('hold_operations_idempotency_unique').on(
      table.idempotencyScopeId,
      table.operationType,
      table.idempotencyKey,
    ),
    uniqueIndex('hold_operations_capture_journal_unique')
      .on(table.journalTransactionId)
      .where(sql`${table.journalTransactionId} IS NOT NULL`),

    check(
      'hold_operations_amount_check',
      sql`${table.amount} > 0`,
    ),

    check(
      'hold_operations_sequence_number_check',
      sql`${table.sequenceNumber} > 0`,
    ),

    check(
      'hold_operations_journal_relationship_check',
      sql`
        (
          ${table.operationType} = 'CAPTURE'
          AND ${table.journalTransactionId} IS NOT NULL
        )
        OR
        (
          ${table.operationType} IN ('PLACE', 'RELEASE', 'EXPIRE')
          AND ${table.journalTransactionId} IS NULL
        )
      `,
    ),

    check(
      'hold_operations_actor_identity_check',
      sql`
        (
          ${table.actorType} = 'SYSTEM'
          AND ${table.actorId} IS NULL
        )
        OR
        (
          ${table.actorType} IN ('USER', 'ADMIN')
          AND ${table.actorId} IS NOT NULL
        )
      `,
    ),

    check(
      'hold_operations_idempotency_key_not_empty_check',
      sql`length(trim(${table.idempotencyKey})) > 0`,
    ),

    check(
      'hold_operations_request_hash_format_check',
      sql`${table.requestHash} ~ '^[a-fA-F0-9]{64}$'`,
    ),

    check(
      'hold_operations_reference_not_empty_check',
      sql`length(trim(${table.reference})) > 0`,
    ),

    check(
      'hold_operations_reason_not_empty_check',
      sql`length(trim(${table.reason})) > 0`,
    ),

    index('hold_operations_hold_created_idx').on(table.holdId, table.createdAt),

    index('hold_operations_journal_transaction_idx').on(
      table.journalTransactionId,
    ),
  ],
);

export type HoldOperation = typeof holdOperations.$inferSelect;
export type NewHoldOperation = typeof holdOperations.$inferInsert;
