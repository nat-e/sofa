#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/672ac951452434dbb1d563a30695a1752be37e15e758d15fee03923ac3432582/contract';
import startContract from '../../snapshots/672ac951452434dbb1d563a30695a1752be37e15e758d15fee03923ac3432582/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/869147544aca86ec957110a67bf0ea062a7e188328ffafd8a53f14537f9ccc0a/contract';
import endContract from '../../snapshots/869147544aca86ec957110a67bf0ea062a7e188328ffafd8a53f14537f9ccc0a/contract.json' with { type: 'json' };
import { Migration, MigrationCLI } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.dropCheckConstraint({
        schema: 'public',
        table: 'Project',
        constraint: 'Project_size_check_f6a2b7cc',
      }),
      this.dropColumn({ schema: 'public', table: 'Project', column: 'size' }),
      this.dropTable({ schema: 'public', table: 'Settings' }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
