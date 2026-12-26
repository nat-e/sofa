#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/09094bdf94ce077c3fed70554a19c9c2c7dcc900aaf643675105df4928f31bd1/contract';
import endContract from '../../snapshots/09094bdf94ce077c3fed70554a19c9c2c7dcc900aaf643675105df4928f31bd1/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/869147544aca86ec957110a67bf0ea062a7e188328ffafd8a53f14537f9ccc0a/contract';
import startContract from '../../snapshots/869147544aca86ec957110a67bf0ea062a7e188328ffafd8a53f14537f9ccc0a/contract.json' with { type: 'json' };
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
        table: 'ProviderToken',
        columns: [
          col('encryptedBlob', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('expiresAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('lastError', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('needsLogin', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('provider', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('revision', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('updatedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [
          primaryKey(['provider']),
          checkExpression(
            'provider_token_provider_valid_b0399592',
            sql`provider IN ('anthropic', 'openai', 'google')`,
          ),
        ],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
