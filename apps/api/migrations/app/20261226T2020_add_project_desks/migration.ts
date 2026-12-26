#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/09094bdf94ce077c3fed70554a19c9c2c7dcc900aaf643675105df4928f31bd1/contract';
import startContract from '../../snapshots/09094bdf94ce077c3fed70554a19c9c2c7dcc900aaf643675105df4928f31bd1/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/1823f8d624f531baf72becab331770ea3d4e1a0296d38ba82969139c608a0cc0/contract';
import endContract from '../../snapshots/1823f8d624f531baf72becab331770ea3d4e1a0296d38ba82969139c608a0cc0/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, sql } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'Project',
        column: col('deskToolsUrl', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'Workspace',
        column: col('lastOutput', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.createIndex({
        schema: 'public',
        table: 'Workspace',
        index: 'Workspace_one_open_desk_per_project_3f9960aa',
        columns: ['projectId'],
        extras: { where: sql`kind = 'desk' AND state <> 'archived'`, unique: true },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
