#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/15e6ecacd7fdc7963fa910d5837471bd6b35c1b73888c51d3d928aab1af9dab0/contract';
import endContract from '../../snapshots/15e6ecacd7fdc7963fa910d5837471bd6b35c1b73888c51d3d928aab1af9dab0/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/61815c18714557a289a8a4cc8cf5f948ed6da78ce92bc1079d6f3bf8e742530f/contract';
import startContract from '../../snapshots/61815c18714557a289a8a4cc8cf5f948ed6da78ce92bc1079d6f3bf8e742530f/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit, sql } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'Workspace',
        column: col('autoWakeLimitedAt', 'timestamptz(3)', {
          codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'Workspace',
        column: col('autoWakesInARow', 'int4', {
          notNull: true,
          default: lit(0),
          codecRef: { codecId: 'pg/int4@1' },
        }),
      }),
      this.addCheckConstraint({
        schema: 'public',
        table: 'Settings',
        constraint: 'settings_max_large_positive_9d1de5e3',
        expression: sql`"maxLargeWorkspaces" >= 1`,
      }),
      this.addCheckConstraint({
        schema: 'public',
        table: 'Workspace',
        constraint: 'workspace_auto_wakes_non_negative_f2806e18',
        expression: sql`"autoWakesInARow" >= 0`,
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
