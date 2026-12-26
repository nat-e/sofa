#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/4d7905716490f6e9b1af819939261ae73ae91633c72139447317e5272b187e3e/contract';
import startContract from '../../snapshots/4d7905716490f6e9b1af819939261ae73ae91633c72139447317e5272b187e3e/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/61815c18714557a289a8a4cc8cf5f948ed6da78ce92bc1079d6f3bf8e742530f/contract';
import endContract from '../../snapshots/61815c18714557a289a8a4cc8cf5f948ed6da78ce92bc1079d6f3bf8e742530f/contract.json' with { type: 'json' };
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
        table: 'Schedule',
        columns: [
          col('createdAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('cron', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('failuresInARow', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('lastRunAt', 'timestamptz(3)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('name', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('paused', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('projectId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('prompt', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('timeZone', 'text', {
            notNull: true,
            default: lit('UTC'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('updatedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression('schedule_failures_non_negative_6468139a', sql`"failuresInARow" >= 0`),
        ],
      }),
      this.addColumn({
        schema: 'public',
        table: 'Workspace',
        column: col('endedAt', 'timestamptz(3)', {
          codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'Workspace',
        column: col('scheduleId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
      }),
      this.addUnique({
        schema: 'public',
        table: 'Schedule',
        constraint: 'Schedule_projectId_name_key',
        columns: ['projectId', 'name'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Schedule',
        index: 'Schedule_projectId_idx_a96e4d92',
        columns: ['projectId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Workspace',
        index: 'Workspace_scheduleId_idx_5a3bfbcb',
        columns: ['scheduleId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Workspace',
        index: 'Workspace_scheduleId_state_idx_4af886f2',
        columns: ['scheduleId', 'state'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'Schedule',
        foreignKey: {
          name: 'Schedule_projectId_fkey',
          columns: ['projectId'],
          references: { schema: 'public', table: 'Project', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'Workspace',
        foreignKey: {
          name: 'Workspace_scheduleId_fkey',
          columns: ['scheduleId'],
          references: { schema: 'public', table: 'Schedule', columns: ['id'] },
          onDelete: 'setNull',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
