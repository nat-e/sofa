#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/4d7905716490f6e9b1af819939261ae73ae91633c72139447317e5272b187e3e/contract';
import endContract from '../../snapshots/4d7905716490f6e9b1af819939261ae73ae91633c72139447317e5272b187e3e/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/af11b28f01e8bb8aef4dce5341c057664eb37612c1db025f8f1283c8ec9654de/contract';
import startContract from '../../snapshots/af11b28f01e8bb8aef4dce5341c057664eb37612c1db025f8f1283c8ec9654de/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, sql } from '@prisma/orm-postgres/migration';
import postgres from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';

const { sql: db } = postgres({ contract: contractFromJson<End>(endContract) });
const STATES_AFTER_FIRST_START = ['running', 'sleeping', 'asleep'] as const;

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'Project',
        column: col('prepareRequest', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'Project',
        column: col('prepareTokenHash', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'Project',
        column: col('preparedRunId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'Project',
        column: col('preparingRunId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'Project',
        column: col('preparingStartedAt', 'timestamptz(3)', {
          codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'Workspace',
        column: col('firstStartedAt', 'timestamptz(3)', {
          codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
        }),
      }),
      // These have run already, so they must never start from a prepared copy
      this.dataTransform(this.endContract, 'backfill-workspace-first-started-at', {
        backfillsColumn: { schema: 'public', table: 'Workspace', column: 'firstStartedAt' },
        check: () =>
          db.public.Workspace.select('id')
            .where((f, fns) =>
              fns.and(fns.eq(f.firstStartedAt, null), fns.in(f.state, STATES_AFTER_FIRST_START)),
            )
            .limit(1),
        run: () =>
          // Prisma would otherwise change "updatedAt" too, to the time this file was run
          db.public.Workspace.update((f) => ({
            firstStartedAt: f.createdAt,
            updatedAt: f.updatedAt,
          })).where((f, fns) =>
            fns.and(fns.eq(f.firstStartedAt, null), fns.in(f.state, STATES_AFTER_FIRST_START)),
          ),
      }),
      this.addCheckConstraint({
        schema: 'public',
        table: 'Project',
        constraint: 'Project_prepareRequest_check_f46c8516',
        expression: sql`"prepareRequest" IN ('incremental', 'fresh')`,
      }),
      this.addUnique({
        schema: 'public',
        table: 'Project',
        constraint: 'Project_prepareTokenHash_key',
        columns: ['prepareTokenHash'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'Project',
        constraint: 'Project_preparedRunId_key',
        columns: ['preparedRunId'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'Project',
        constraint: 'Project_preparingRunId_key',
        columns: ['preparingRunId'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
