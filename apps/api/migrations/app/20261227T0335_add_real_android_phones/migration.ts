#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/1b15f61e601ec6a0875309119f136b10831ffb8463a5c123c211a89263a06e4a/contract';
import endContract from '../../snapshots/1b15f61e601ec6a0875309119f136b10831ffb8463a5c123c211a89263a06e4a/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/e7637e5ceea7741015dce26663cf5ad36df509b409a94ca94c823560f5fedba5/contract';
import startContract from '../../snapshots/e7637e5ceea7741015dce26663cf5ad36df509b409a94ca94c823560f5fedba5/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit, sql } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.dropIndex({
        schema: 'public',
        table: 'PhoneLoan',
        index: 'PhoneLoan_state_platform_createdAt_idx_7a57bd0b',
      }),
      this.dropIndex({
        schema: 'public',
        table: 'PhoneLoan',
        index: 'PhoneLoan_workspaceId_platform_createdAt_idx_96c039e7',
      }),
      this.dropIndex({ schema: 'public', table: 'PhoneLoan', index: 'phone_loan_open_25015c50' }),
      this.addColumn({
        schema: 'public',
        table: 'PhoneLoan',
        column: col('real', 'bool', {
          notNull: true,
          default: lit(false),
          codecRef: { codecId: 'pg/bool@1' },
        }),
      }),
      this.addCheckConstraint({
        schema: 'public',
        table: 'PhoneLoan',
        constraint: 'phone_loan_real_android_only_c6ffb7e2',
        expression: sql`NOT "real" OR (platform = 'android' AND NOT "full")`,
      }),
      this.createIndex({
        schema: 'public',
        table: 'PhoneLoan',
        index: 'PhoneLoan_state_platform_real_createdAt_idx_9e0ac936',
        columns: ['state', 'platform', 'real', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'PhoneLoan',
        index: 'PhoneLoan_workspaceId_platform_real_createdAt_idx_017966df',
        columns: ['workspaceId', 'platform', 'real', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'PhoneLoan',
        index: 'phone_loan_open_72469f99',
        columns: ['workspaceId', 'platform', 'real'],
        extras: { where: sql`state <> 'ended'`, unique: true },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
