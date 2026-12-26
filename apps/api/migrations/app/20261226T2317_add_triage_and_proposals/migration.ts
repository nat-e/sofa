#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/6b8e149387cfa60fbdaa342dc4cecabfe288959e52fb5eed72caf9d13711726e/contract';
import startContract from '../../snapshots/6b8e149387cfa60fbdaa342dc4cecabfe288959e52fb5eed72caf9d13711726e/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/a04bfc549323e5e8045ed47c6dd5a20bd1249cd3d28ff09ef285adde8d1ebc78/contract';
import endContract from '../../snapshots/a04bfc549323e5e8045ed47c6dd5a20bd1249cd3d28ff09ef285adde8d1ebc78/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  checkExpression,
  col,
  primaryKey,
  sql,
} from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'EventCooldown',
        columns: [
          col('createdAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('expiresAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('externalId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('projectId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('source', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'EventCooldown_source_check_109e250a',
            sql`"source" IN ('github', 'linear', 'sentry', 'custom')`,
          ),
        ],
      }),
      this.addColumn({
        schema: 'public',
        table: 'Workspace',
        column: col('proposalSummary', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'Workspace',
        column: col('proposedByWorkspaceId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
      }),
      this.addUnique({
        schema: 'public',
        table: 'EventCooldown',
        constraint: 'EventCooldown_projectId_source_externalId_key',
        columns: ['projectId', 'source', 'externalId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'EventCooldown',
        index: 'EventCooldown_expiresAt_idx_6b6b8c10',
        columns: ['expiresAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'EventCooldown',
        index: 'EventCooldown_projectId_idx_a96e4d92',
        columns: ['projectId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Workspace',
        index: 'Workspace_proposedByWorkspaceId_idx_379510cb',
        columns: ['proposedByWorkspaceId'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'EventCooldown',
        foreignKey: {
          name: 'EventCooldown_projectId_fkey',
          columns: ['projectId'],
          references: { schema: 'public', table: 'Project', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'Workspace',
        foreignKey: {
          name: 'Workspace_proposedByWorkspaceId_fkey',
          columns: ['proposedByWorkspaceId'],
          references: { schema: 'public', table: 'Workspace', columns: ['id'] },
          onDelete: 'setNull',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
