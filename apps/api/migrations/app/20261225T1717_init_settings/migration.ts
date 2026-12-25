#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/6470b251bf40f78cddaae6f14f6bfa714f47265b037dadb56a5f0657cb2ee864/contract';
import endContract from '../../snapshots/6470b251bf40f78cddaae6f14f6bfa714f47265b037dadb56a5f0657cb2ee864/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  checkExpression,
  col,
  lit,
  primaryKey,
  sql,
} from '@prisma/orm-postgres/migration';

export default class M extends Migration<never, End> {
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createSchema({ schema: 'public' }),
      this.createTable({
        schema: 'public',
        table: 'Settings',
        columns: [
          col('id', 'int4', { notNull: true, default: lit(1), codecRef: { codecId: 'pg/int4@1' } }),
          col('maxLargeWorkspaces', 'int4', {
            notNull: true,
            default: lit(4),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('paused', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('updatedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression('settings_single_row_7faf435e', sql`id = 1`),
        ],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
