#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/28f564507c9ead810618cbac6a37b6cc03c6756f5a3b0eda0b29efc0778b5280/contract';
import startContract from '../../snapshots/28f564507c9ead810618cbac6a37b6cc03c6756f5a3b0eda0b29efc0778b5280/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/ed48497587bc28652d41dcb9ea9356ad1743d70b77358bea6f121d2a9b777528/contract';
import endContract from '../../snapshots/ed48497587bc28652d41dcb9ea9356ad1743d70b77358bea6f121d2a9b777528/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'GitHubLogin',
        columns: [
          col('encryptedTokens', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('expiresAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('githubId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('login', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('needsLogin', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('updatedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('userId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['userId'])],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'GitHubLogin',
        foreignKey: {
          name: 'GitHubLogin_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
