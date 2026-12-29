#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/7faf52568334292ff6b7facd9bd3e75f46084c1f314feb18635f4775ff1273b2/contract';
import startContract from '../../snapshots/7faf52568334292ff6b7facd9bd3e75f46084c1f314feb18635f4775ff1273b2/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/bde4e266a0ee364eedfcd5392899ac42276c8f8afdcb5cf7e950d0ba43955be9/contract';
import endContract from '../../snapshots/bde4e266a0ee364eedfcd5392899ac42276c8f8afdcb5cf7e950d0ba43955be9/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.dropColumn({ schema: 'public', table: 'Project', column: 'secretName' }),
      this.createTable({
        schema: 'public',
        table: 'ProjectSecret',
        columns: [
          col('encryptedValue', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('name', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('projectId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('updatedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [primaryKey(['projectId', 'name'])],
      }),
      this.createIndex({
        schema: 'public',
        table: 'ProjectSecret',
        index: 'ProjectSecret_projectId_idx_a96e4d92',
        columns: ['projectId'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'ProjectSecret',
        foreignKey: {
          name: 'ProjectSecret_projectId_fkey',
          columns: ['projectId'],
          references: { schema: 'public', table: 'Project', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
