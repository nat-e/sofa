#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/1b15f61e601ec6a0875309119f136b10831ffb8463a5c123c211a89263a06e4a/contract';
import startContract from '../../snapshots/1b15f61e601ec6a0875309119f136b10831ffb8463a5c123c211a89263a06e4a/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/7de41a373fd77ae96644bc992a242374f0ba42d1784987a515a53e5f2b4a1eb3/contract';
import endContract from '../../snapshots/7de41a373fd77ae96644bc992a242374f0ba42d1784987a515a53e5f2b4a1eb3/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit, sql } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.dropCheckConstraint({
        schema: 'public',
        table: 'Repo',
        constraint: 'Repo_access_check_22d12677',
      }),
      this.setDefault({
        schema: 'public',
        table: 'Repo',
        column: col('access', 'text', {
          default: lit('write'),
          codecRef: { codecId: 'pg/text@1' },
        }),
      }),
      this.replaceStoredValue({
        schema: 'public',
        table: 'Repo',
        column: 'access',
        from: 'branches',
        to: 'write',
        codecRef: { codecId: 'pg/text@1' },
      }),
      this.replaceStoredValue({
        schema: 'public',
        table: 'Repo',
        column: 'access',
        from: 'direct',
        to: 'write',
        codecRef: { codecId: 'pg/text@1' },
      }),
      this.addCheckConstraint({
        schema: 'public',
        table: 'Repo',
        constraint: 'Repo_access_check_fd8a4305',
        expression: sql`"access" IN ('read', 'write')`,
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
