#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/08ce3b457dbc0d27fd499828685c856311be046e942adab4872c8e1c4a1f809a/contract';
import startContract from '../../snapshots/08ce3b457dbc0d27fd499828685c856311be046e942adab4872c8e1c4a1f809a/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/e7637e5ceea7741015dce26663cf5ad36df509b409a94ca94c823560f5fedba5/contract';
import endContract from '../../snapshots/e7637e5ceea7741015dce26663cf5ad36df509b409a94ca94c823560f5fedba5/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  checkExpression,
  col,
  lit,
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
        table: 'Build',
        columns: [
          col('command', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('cpu', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('error', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('folder', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('label', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('lastUsedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('logLength', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('logTail', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('outputGlob', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('outputPath', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('platform', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('projectId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('repo', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('state', 'text', {
            notNull: true,
            default: lit('uploading'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('updatedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('workspaceId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression('Build_cpu_check_4553c9fb', sql`"cpu" IN ('x86_64', 'arm64')`),
          checkExpression('Build_platform_check_1117fe55', sql`"platform" IN ('ios', 'android')`),
          checkExpression(
            'Build_state_check_072f1e38',
            sql`"state" IN ('uploading', 'queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired')`,
          ),
          checkExpression(
            'build_succeeded_complete_48ff8427',
            sql`state <> 'succeeded' OR "outputPath" IS NOT NULL`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'BuildWaiter',
        columns: [
          col('buildId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('createdAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('workspaceId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'LastMac',
        columns: [
          col('cpu', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'int4', { notNull: true, default: lit(1), codecRef: { codecId: 'pg/int4@1' } }),
          col('updatedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression('LastMac_cpu_check_4553c9fb', sql`"cpu" IN ('x86_64', 'arm64')`),
          checkExpression('last_mac_single_row_7faf435e', sql`id = 1`),
        ],
      }),
      this.addUnique({
        schema: 'public',
        table: 'BuildWaiter',
        constraint: 'BuildWaiter_buildId_workspaceId_key',
        columns: ['buildId', 'workspaceId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Build',
        index: 'Build_projectId_idx_a96e4d92',
        columns: ['projectId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Build',
        index: 'Build_state_createdAt_idx_f9712fdb',
        columns: ['state', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Build',
        index: 'Build_workspaceId_idx_ba65f874',
        columns: ['workspaceId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Build',
        index: 'build_label_open_d04e439d',
        columns: ['projectId', 'label', 'platform', 'cpu'],
        extras: {
          where: sql`label IS NOT NULL AND state IN ('uploading', 'queued', 'running', 'succeeded')`,
          unique: true,
        },
      }),
      this.createIndex({
        schema: 'public',
        table: 'BuildWaiter',
        index: 'BuildWaiter_buildId_idx_521017a5',
        columns: ['buildId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'BuildWaiter',
        index: 'BuildWaiter_workspaceId_idx_ba65f874',
        columns: ['workspaceId'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'Build',
        foreignKey: {
          name: 'Build_projectId_fkey',
          columns: ['projectId'],
          references: { schema: 'public', table: 'Project', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'Build',
        foreignKey: {
          name: 'Build_workspaceId_fkey',
          columns: ['workspaceId'],
          references: { schema: 'public', table: 'Workspace', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'BuildWaiter',
        foreignKey: {
          name: 'BuildWaiter_buildId_fkey',
          columns: ['buildId'],
          references: { schema: 'public', table: 'Build', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'BuildWaiter',
        foreignKey: {
          name: 'BuildWaiter_workspaceId_fkey',
          columns: ['workspaceId'],
          references: { schema: 'public', table: 'Workspace', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
