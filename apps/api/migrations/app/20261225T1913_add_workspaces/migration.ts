#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/2d1c0aff555b3bd68bd817b5e2bebfdadcdf4a4f962dc3eb39656f2c6379ab28/contract';
import endContract from '../../snapshots/2d1c0aff555b3bd68bd817b5e2bebfdadcdf4a4f962dc3eb39656f2c6379ab28/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/499b899beaab627030a323c974143fdf714bc1bd4738aadb44692aa3955b33a0/contract';
import startContract from '../../snapshots/499b899beaab627030a323c974143fdf714bc1bd4738aadb44692aa3955b33a0/contract.json' with { type: 'json' };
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
        table: 'Workspace',
        columns: [
          col('agentState', 'text', {
            notNull: true,
            default: lit('idle'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('createdAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('failureReason', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('kind', 'text', {
            notNull: true,
            default: lit('task'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('lastActiveAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('name', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('previewToken', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('projectId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('prompt', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('state', 'text', {
            notNull: true,
            default: lit('queued'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('tokenHash', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('version', 'int4', {
            notNull: true,
            default: lit(1),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('waitingFor', 'text', { codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'Workspace_agentState_check_bdac5bd0',
            sql`"agentState" IN ('idle', 'working', 'background', 'waiting', 'done', 'error')`,
          ),
          checkExpression(
            'Workspace_kind_check_75590232',
            sql`"kind" IN ('task', 'desk', 'triage', 'job')`,
          ),
          checkExpression(
            'Workspace_state_check_3fec0763',
            sql`"state" IN ('queued', 'proposed', 'starting', 'running', 'sleeping', 'asleep', 'failed', 'archived')`,
          ),
          checkExpression('workspace_version_positive_c2490804', sql`version >= 1`),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'WorkspaceBranch',
        columns: [
          col('branch', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('repo', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('workspaceId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.dropNotNull({ schema: 'public', table: 'ServiceMount', column: 'folder' }),
      this.addUnique({
        schema: 'public',
        table: 'Workspace',
        constraint: 'Workspace_name_key',
        columns: ['name'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'Workspace',
        constraint: 'Workspace_previewToken_key',
        columns: ['previewToken'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'Workspace',
        constraint: 'Workspace_tokenHash_key',
        columns: ['tokenHash'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'WorkspaceBranch',
        constraint: 'WorkspaceBranch_workspaceId_repo_key',
        columns: ['workspaceId', 'repo'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Workspace',
        index: 'Workspace_projectId_idx_a96e4d92',
        columns: ['projectId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Workspace',
        index: 'Workspace_state_createdAt_idx_f9712fdb',
        columns: ['state', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'WorkspaceBranch',
        index: 'WorkspaceBranch_workspaceId_idx_ba65f874',
        columns: ['workspaceId'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'Workspace',
        foreignKey: {
          name: 'Workspace_projectId_fkey',
          columns: ['projectId'],
          references: { schema: 'public', table: 'Project', columns: ['id'] },
          onDelete: 'restrict',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'WorkspaceBranch',
        foreignKey: {
          name: 'WorkspaceBranch_workspaceId_fkey',
          columns: ['workspaceId'],
          references: { schema: 'public', table: 'Workspace', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
