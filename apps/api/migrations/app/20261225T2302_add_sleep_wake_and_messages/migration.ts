#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/a66e7e62c64be5570e95eece9d7ac9f29b6c7b1e8ca627f894967987071acdce/contract';
import startContract from '../../snapshots/a66e7e62c64be5570e95eece9d7ac9f29b6c7b1e8ca627f894967987071acdce/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/af11b28f01e8bb8aef4dce5341c057664eb37612c1db025f8f1283c8ec9654de/contract';
import endContract from '../../snapshots/af11b28f01e8bb8aef4dce5341c057664eb37612c1db025f8f1283c8ec9654de/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'Message',
        columns: [
          col('createdAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('deliveredAt', 'timestamptz(3)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('text', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('workspaceId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.addColumn({
        schema: 'public',
        table: 'Workspace',
        column: col('wakeRequested', 'bool', {
          notNull: true,
          default: lit(false),
          codecRef: { codecId: 'pg/bool@1' },
        }),
      }),
      this.createIndex({
        schema: 'public',
        table: 'Message',
        index: 'Message_workspaceId_deliveredAt_createdAt_idx_1e5c1aaf',
        columns: ['workspaceId', 'deliveredAt', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Message',
        index: 'Message_workspaceId_idx_ba65f874',
        columns: ['workspaceId'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'Message',
        foreignKey: {
          name: 'Message_workspaceId_fkey',
          columns: ['workspaceId'],
          references: { schema: 'public', table: 'Workspace', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
