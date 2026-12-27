#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/08ce3b457dbc0d27fd499828685c856311be046e942adab4872c8e1c4a1f809a/contract';
import endContract from '../../snapshots/08ce3b457dbc0d27fd499828685c856311be046e942adab4872c8e1c4a1f809a/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/a04bfc549323e5e8045ed47c6dd5a20bd1249cd3d28ff09ef285adde8d1ebc78/contract';
import startContract from '../../snapshots/a04bfc549323e5e8045ed47c6dd5a20bd1249cd3d28ff09ef285adde8d1ebc78/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  checkExpression,
  col,
  lit,
  primaryKey,
  sql,
} from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'PhoneLoan',
        columns: [
          col('cpu', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('endReason', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('full', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('heldAt', 'timestamptz(3)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('leaseId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('platform', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('state', 'text', {
            notNull: true,
            default: lit('waiting'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('updatedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('workspaceId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression('PhoneLoan_cpu_check_4553c9fb', sql`"cpu" IN ('x86_64', 'arm64')`),
          checkExpression(
            'PhoneLoan_platform_check_1117fe55',
            sql`"platform" IN ('ios', 'android')`,
          ),
          checkExpression(
            'PhoneLoan_state_check_c3437047',
            sql`"state" IN ('waiting', 'held', 'ended')`,
          ),
          checkExpression(
            'phone_loan_held_complete_10e8720a',
            sql`state <> 'held' OR ("leaseId" IS NOT NULL AND cpu IS NOT NULL AND "heldAt" IS NOT NULL)`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'PhoneLoanPort',
        columns: [
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('loanId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('port', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression('phone_loan_port_range_24bdd99f', sql`port BETWEEN 1024 AND 65535`),
        ],
      }),
      this.addUnique({
        schema: 'public',
        table: 'PhoneLoanPort',
        constraint: 'PhoneLoanPort_loanId_port_key',
        columns: ['loanId', 'port'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'PhoneLoan',
        index: 'PhoneLoan_state_platform_createdAt_idx_7a57bd0b',
        columns: ['state', 'platform', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'PhoneLoan',
        index: 'PhoneLoan_workspaceId_idx_ba65f874',
        columns: ['workspaceId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'PhoneLoan',
        index: 'PhoneLoan_workspaceId_platform_createdAt_idx_96c039e7',
        columns: ['workspaceId', 'platform', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'PhoneLoan',
        index: 'phone_loan_open_25015c50',
        columns: ['workspaceId', 'platform'],
        extras: { where: sql`state <> 'ended'`, unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'PhoneLoanPort',
        index: 'PhoneLoanPort_loanId_idx_d4eddfc5',
        columns: ['loanId'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'PhoneLoan',
        foreignKey: {
          name: 'PhoneLoan_workspaceId_fkey',
          columns: ['workspaceId'],
          references: { schema: 'public', table: 'Workspace', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'PhoneLoanPort',
        foreignKey: {
          name: 'PhoneLoanPort_loanId_fkey',
          columns: ['loanId'],
          references: { schema: 'public', table: 'PhoneLoan', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
