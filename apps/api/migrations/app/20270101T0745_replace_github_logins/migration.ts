#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/5ccb9f0402701fbea54e5065392bb5c8bf507085c2775968c54e63d63368d32e/contract';
import endContract from '../../snapshots/5ccb9f0402701fbea54e5065392bb5c8bf507085c2775968c54e63d63368d32e/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/bde4e266a0ee364eedfcd5392899ac42276c8f8afdcb5cf7e950d0ba43955be9/contract';
import startContract from '../../snapshots/bde4e266a0ee364eedfcd5392899ac42276c8f8afdcb5cf7e950d0ba43955be9/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.dropTable({ schema: 'public', table: 'GitHubLogin' }),
      this.createTable({
        schema: 'public',
        table: 'UserLogin',
        columns: [
          col('accountId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('accountName', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('encryptedSecrets', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('needsLogin', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('service', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['userId', 'service'])],
      }),
      this.createIndex({
        schema: 'public',
        table: 'UserLogin',
        index: 'UserLogin_userId_idx_a489d58a',
        columns: ['userId'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'UserLogin',
        foreignKey: {
          name: 'UserLogin_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
