#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/1823f8d624f531baf72becab331770ea3d4e1a0296d38ba82969139c608a0cc0/contract';
import startContract from '../../snapshots/1823f8d624f531baf72becab331770ea3d4e1a0296d38ba82969139c608a0cc0/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/6b8e149387cfa60fbdaa342dc4cecabfe288959e52fb5eed72caf9d13711726e/contract';
import endContract from '../../snapshots/6b8e149387cfa60fbdaa342dc4cecabfe288959e52fb5eed72caf9d13711726e/contract.json' with { type: 'json' };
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
        table: 'EventRule',
        columns: [
          col('createdAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('eventType', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('failuresInARow', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('label', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('paused', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('projectId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('prompt', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('source', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'EventRule_source_check_109e250a',
            sql`"source" IN ('github', 'linear', 'sentry', 'custom')`,
          ),
          checkExpression('event_rule_failures_non_negative_6468139a', sql`"failuresInARow" >= 0`),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'ReceivedEvent',
        columns: [
          col('dedupKey', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('eventType', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('receivedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('source', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'ReceivedEvent_source_check_109e250a',
            sql`"source" IN ('github', 'linear', 'sentry', 'custom')`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'WorkspaceLink',
        columns: [
          col('closedAt', 'timestamptz(3)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('createdAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('externalId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('source', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('workspaceId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'WorkspaceLink_source_check_109e250a',
            sql`"source" IN ('github', 'linear', 'sentry', 'custom')`,
          ),
        ],
      }),
      this.addColumn({
        schema: 'public',
        table: 'Workspace',
        column: col('eventRuleId', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
      }),
      this.addUnique({
        schema: 'public',
        table: 'ReceivedEvent',
        constraint: 'ReceivedEvent_dedupKey_key',
        columns: ['dedupKey'],
      }),
      this.addCheckConstraint({
        schema: 'public',
        table: 'Workspace',
        constraint: 'workspace_single_trigger_6c68fd02',
        expression: sql`"scheduleId" IS NULL OR "eventRuleId" IS NULL`,
      }),
      this.createIndex({
        schema: 'public',
        table: 'EventRule',
        index: 'EventRule_projectId_idx_a96e4d92',
        columns: ['projectId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'EventRule',
        index: 'EventRule_projectId_source_eventType_idx_e881e17c',
        columns: ['projectId', 'source', 'eventType'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'EventRule',
        index: 'event_rule_unique_0d44ba76',
        expression: sql`"projectId", source, "eventType", (COALESCE(lower(label), ''))`,
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'ReceivedEvent',
        index: 'ReceivedEvent_receivedAt_idx_9e532856',
        columns: ['receivedAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Workspace',
        index: 'Workspace_eventRuleId_idx_b35b3344',
        columns: ['eventRuleId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Workspace',
        index: 'Workspace_eventRuleId_state_idx_9f3f1643',
        columns: ['eventRuleId', 'state'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'WorkspaceLink',
        index: 'WorkspaceLink_workspaceId_closedAt_idx_913cfe26',
        columns: ['workspaceId', 'closedAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'WorkspaceLink',
        index: 'WorkspaceLink_workspaceId_idx_ba65f874',
        columns: ['workspaceId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'WorkspaceLink',
        index: 'workspace_link_open_a6c92f88',
        columns: ['source', 'externalId'],
        extras: { where: sql`"closedAt" IS NULL`, unique: true },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'EventRule',
        foreignKey: {
          name: 'EventRule_projectId_fkey',
          columns: ['projectId'],
          references: { schema: 'public', table: 'Project', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'Workspace',
        foreignKey: {
          name: 'Workspace_eventRuleId_fkey',
          columns: ['eventRuleId'],
          references: { schema: 'public', table: 'EventRule', columns: ['id'] },
          onDelete: 'setNull',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'WorkspaceLink',
        foreignKey: {
          name: 'WorkspaceLink_workspaceId_fkey',
          columns: ['workspaceId'],
          references: { schema: 'public', table: 'Workspace', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
