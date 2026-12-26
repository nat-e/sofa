#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/15e6ecacd7fdc7963fa910d5837471bd6b35c1b73888c51d3d928aab1af9dab0/contract';
import startContract from '../../snapshots/15e6ecacd7fdc7963fa910d5837471bd6b35c1b73888c51d3d928aab1af9dab0/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/672ac951452434dbb1d563a30695a1752be37e15e758d15fee03923ac3432582/contract';
import endContract from '../../snapshots/672ac951452434dbb1d563a30695a1752be37e15e758d15fee03923ac3432582/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, rawSql } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'Project',
        column: col('cpuLimit', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'Project',
        column: col('cpuRequest', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'Project',
        column: col('memoryLimit', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'Project',
        column: col('memoryRequest', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'Project',
        column: col('storage', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      // Not a `dataTransform`, which would also change `updatedAt`
      rawSql({
        id: 'data_migration.fill-project-resources',
        label: 'Fill the resources of projects from their size',
        operationClass: 'data',
        target: { id: 'postgres' },
        precheck: [],
        execute: [
          {
            description: 'give each project the values of its size',
            sql: `UPDATE "public"."Project" AS project
SET "cpuRequest" = resources."cpuRequest",
    "memoryRequest" = resources."memoryRequest",
    "memoryLimit" = resources."memoryLimit",
    "storage" = resources."storage"
FROM (VALUES
  ('small', '100m', '128Mi', '1Gi', '5Gi'),
  ('large', '250m', '256Mi', '8Gi', '25Gi')
) AS resources ("size", "cpuRequest", "memoryRequest", "memoryLimit", "storage")
WHERE project."size" = resources."size"`,
          },
        ],
        postcheck: [
          {
            description: 'every project has its resources',
            sql: `SELECT NOT EXISTS (
  SELECT 1 FROM "public"."Project"
  WHERE num_nulls("cpuRequest", "memoryRequest", "memoryLimit", "storage") > 0
)`,
          },
        ],
      }),
      this.setNotNull({ schema: 'public', table: 'Project', column: 'cpuRequest' }),
      this.setNotNull({ schema: 'public', table: 'Project', column: 'memoryLimit' }),
      this.setNotNull({ schema: 'public', table: 'Project', column: 'memoryRequest' }),
      this.setNotNull({ schema: 'public', table: 'Project', column: 'storage' }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
