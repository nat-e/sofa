#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/499b899beaab627030a323c974143fdf714bc1bd4738aadb44692aa3955b33a0/contract';
import endContract from '../../snapshots/499b899beaab627030a323c974143fdf714bc1bd4738aadb44692aa3955b33a0/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/6470b251bf40f78cddaae6f14f6bfa714f47265b037dadb56a5f0657cb2ee864/contract';
import startContract from '../../snapshots/6470b251bf40f78cddaae6f14f6bfa714f47265b037dadb56a5f0657cb2ee864/contract.json' with { type: 'json' };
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
        table: 'Preview',
        columns: [
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('name', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('port', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('projectId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression('preview_port_range_8f44d409', sql`port BETWEEN 1 AND 65535`),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'Project',
        columns: [
          col('createdAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('devCommand', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('instructions', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('maxWorkspaces', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('name', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('paused', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('prepareError', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('preparedAt', 'timestamptz(3)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('readToolsUrl', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('secretName', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('setupCommand', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('size', 'text', {
            notNull: true,
            default: lit('small'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('updatedAt', 'timestamptz(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('writeToolsUrl', 'text', { codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression('Project_size_check_f6a2b7cc', sql`"size" IN ('small', 'large')`),
          checkExpression(
            'project_max_workspaces_positive_25b98f39',
            sql`"maxWorkspaces" IS NULL OR "maxWorkspaces" >= 1`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'Repo',
        columns: [
          col('access', 'text', {
            notNull: true,
            default: lit('branches'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('defaultBranch', 'text', {
            notNull: true,
            default: lit('main'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('name', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('position', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('projectId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('url', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'Repo_access_check_22d12677',
            sql`"access" IN ('read', 'branches', 'direct')`,
          ),
          checkExpression('repo_position_non_negative_c03c2ccb', sql`position >= 0`),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'Service',
        columns: [
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('image', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('name', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('projectId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'ServiceMount',
        columns: [
          col('folder', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('path', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('serviceId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'ServiceVariable',
        columns: [
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('name', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('serviceId', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('value', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.addUnique({
        schema: 'public',
        table: 'Preview',
        constraint: 'Preview_projectId_name_key',
        columns: ['projectId', 'name'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'Preview',
        constraint: 'Preview_projectId_port_key',
        columns: ['projectId', 'port'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'Project',
        constraint: 'Project_name_key',
        columns: ['name'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'Repo',
        constraint: 'Repo_projectId_name_key',
        columns: ['projectId', 'name'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'Repo',
        constraint: 'Repo_projectId_position_key',
        columns: ['projectId', 'position'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'Service',
        constraint: 'Service_projectId_name_key',
        columns: ['projectId', 'name'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'ServiceMount',
        constraint: 'ServiceMount_serviceId_path_key',
        columns: ['serviceId', 'path'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'ServiceVariable',
        constraint: 'ServiceVariable_serviceId_name_key',
        columns: ['serviceId', 'name'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Preview',
        index: 'Preview_projectId_idx_a96e4d92',
        columns: ['projectId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Repo',
        index: 'Repo_projectId_idx_a96e4d92',
        columns: ['projectId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Service',
        index: 'Service_projectId_idx_a96e4d92',
        columns: ['projectId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'ServiceMount',
        index: 'ServiceMount_serviceId_idx_b5d9acbf',
        columns: ['serviceId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'ServiceVariable',
        index: 'ServiceVariable_serviceId_idx_b5d9acbf',
        columns: ['serviceId'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'Preview',
        foreignKey: {
          name: 'Preview_projectId_fkey',
          columns: ['projectId'],
          references: { schema: 'public', table: 'Project', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'Repo',
        foreignKey: {
          name: 'Repo_projectId_fkey',
          columns: ['projectId'],
          references: { schema: 'public', table: 'Project', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'Service',
        foreignKey: {
          name: 'Service_projectId_fkey',
          columns: ['projectId'],
          references: { schema: 'public', table: 'Project', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'ServiceMount',
        foreignKey: {
          name: 'ServiceMount_serviceId_fkey',
          columns: ['serviceId'],
          references: { schema: 'public', table: 'Service', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'ServiceVariable',
        foreignKey: {
          name: 'ServiceVariable_serviceId_fkey',
          columns: ['serviceId'],
          references: { schema: 'public', table: 'Service', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
