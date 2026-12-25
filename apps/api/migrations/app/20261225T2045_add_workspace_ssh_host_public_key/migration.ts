#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/2d1c0aff555b3bd68bd817b5e2bebfdadcdf4a4f962dc3eb39656f2c6379ab28/contract';
import startContract from '../../snapshots/2d1c0aff555b3bd68bd817b5e2bebfdadcdf4a4f962dc3eb39656f2c6379ab28/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/a66e7e62c64be5570e95eece9d7ac9f29b6c7b1e8ca627f894967987071acdce/contract';
import endContract from '../../snapshots/a66e7e62c64be5570e95eece9d7ac9f29b6c7b1e8ca627f894967987071acdce/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'Workspace',
        column: col('sshHostPublicKey', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
