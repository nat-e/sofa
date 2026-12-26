#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/15e6ecacd7fdc7963fa910d5837471bd6b35c1b73888c51d3d928aab1af9dab0/contract';
import startContract from '../../snapshots/15e6ecacd7fdc7963fa910d5837471bd6b35c1b73888c51d3d928aab1af9dab0/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/672ac951452434dbb1d563a30695a1752be37e15e758d15fee03923ac3432582/contract';
import endContract from '../../snapshots/672ac951452434dbb1d563a30695a1752be37e15e758d15fee03923ac3432582/contract.json' with { type: 'json' };
import type { WhereFilter } from '@prisma/orm-family-sql/builder/types';
import { Migration, MigrationCLI, col } from '@prisma/orm-postgres/migration';
import postgres from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';

const { sql: db } = postgres({ contract: contractFromJson<End>(endContract) });

const RESOURCES_BY_SIZE = [
  { size: 'small', cpuRequest: '100m', memoryRequest: '128Mi', memoryLimit: '1Gi', storage: '5Gi' },
  { size: 'large', cpuRequest: '250m', memoryRequest: '256Mi', memoryLimit: '8Gi', storage: '25Gi' },
] as const;

/** Matches the projects that miss a required resource. */
const isUnfilled: WhereFilter<End, 'public', 'Project'> = (f, fns) =>
  fns.or(
    fns.eq(f.cpuRequest, null),
    fns.eq(f.memoryRequest, null),
    fns.eq(f.memoryLimit, null),
    fns.eq(f.storage, null),
  );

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
      this.dataTransform(this.endContract, 'fill-project-resources', {
        check: () => db.public.Project.select('id').where(isUnfilled).limit(1),
        run: RESOURCES_BY_SIZE.map(
          ({ size, cpuRequest, memoryRequest, memoryLimit, storage }) =>
            () =>
              db.public.Project.update((f, fns) => {
                // Raw, as this callback has no helper for literals
                const text = (value: string) => fns.raw`${value}`.returns('pg/text@1');
                return {
                  cpuRequest: text(cpuRequest),
                  memoryRequest: text(memoryRequest),
                  memoryLimit: text(memoryLimit),
                  storage: text(storage),
                  // Prisma would otherwise set it to the time this file was run
                  updatedAt: f.updatedAt,
                };
              })
                .where((f, fns) => fns.eq(f.size, size))
                .where(isUnfilled),
        ),
      }),
      this.setNotNull({ schema: 'public', table: 'Project', column: 'cpuRequest' }),
      this.setNotNull({ schema: 'public', table: 'Project', column: 'memoryLimit' }),
      this.setNotNull({ schema: 'public', table: 'Project', column: 'memoryRequest' }),
      this.setNotNull({ schema: 'public', table: 'Project', column: 'storage' }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
