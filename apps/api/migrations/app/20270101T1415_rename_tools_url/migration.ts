#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/4b845a1c70749b3793a7ed481c2d2906d6ed622f2a91dc9a398740600102538c/contract';
import endContract from '../../snapshots/4b845a1c70749b3793a7ed481c2d2906d6ed622f2a91dc9a398740600102538c/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/5ccb9f0402701fbea54e5065392bb5c8bf507085c2775968c54e63d63368d32e/contract';
import startContract from '../../snapshots/5ccb9f0402701fbea54e5065392bb5c8bf507085c2775968c54e63d63368d32e/contract.json' with { type: 'json' };
import { Migration, MigrationCLI } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      ...this.renameColumn({
        schema: 'public',
        table: 'Project',
        column: 'toolsUrl',
        to: 'metorialUrl',
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
