#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/7faf52568334292ff6b7facd9bd3e75f46084c1f314feb18635f4775ff1273b2/contract';
import endContract from '../../snapshots/7faf52568334292ff6b7facd9bd3e75f46084c1f314feb18635f4775ff1273b2/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/ed48497587bc28652d41dcb9ea9356ad1743d70b77358bea6f121d2a9b777528/contract';
import startContract from '../../snapshots/ed48497587bc28652d41dcb9ea9356ad1743d70b77358bea6f121d2a9b777528/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, sql } from '@prisma/orm-postgres/migration';
import postgres from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';

const { sql: db } = postgres({ contract: contractFromJson<Start>(startContract) });

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      // Only these: the migration must fail if any other workspace has no user
      this.dataTransform(this.startContract, 'delete-archived-workspaces-without-user', {
        check: () =>
          db.public.Workspace.select('id')
            .where((f, fns) => fns.and(fns.eq(f.state, 'archived'), fns.eq(f.userId, null)))
            .limit(1),
        run: () =>
          db.public.Workspace.delete().where((f, fns) =>
            fns.and(fns.eq(f.state, 'archived'), fns.eq(f.userId, null)),
          ),
      }),
      ...this.renameColumn({
        schema: 'public',
        table: 'Project',
        column: 'writeToolsUrl',
        to: 'toolsUrl',
      }),
      this.dropConstraint({
        schema: 'public',
        table: 'Workspace',
        constraint: 'Workspace_eventRuleId_fkey',
        kind: 'foreignKey',
      }),
      this.dropConstraint({
        schema: 'public',
        table: 'Workspace',
        constraint: 'Workspace_proposedByWorkspaceId_fkey',
        kind: 'foreignKey',
      }),
      this.dropConstraint({
        schema: 'public',
        table: 'Workspace',
        constraint: 'Workspace_scheduleId_fkey',
        kind: 'foreignKey',
      }),
      this.dropConstraint({
        schema: 'public',
        table: 'Workspace',
        constraint: 'Workspace_userId_fkey',
        kind: 'foreignKey',
      }),
      this.dropTable({ schema: 'public', table: 'EventCooldown' }),
      this.dropCheckConstraint({
        schema: 'public',
        table: 'EventRule',
        constraint: 'event_rule_failures_non_negative_6468139a',
      }),
      this.dropColumn({ schema: 'public', table: 'EventRule', column: 'failuresInARow' }),
      this.dropColumn({ schema: 'public', table: 'Project', column: 'deskToolsUrl' }),
      this.dropColumn({ schema: 'public', table: 'Project', column: 'readToolsUrl' }),
      this.dropCheckConstraint({
        schema: 'public',
        table: 'Schedule',
        constraint: 'schedule_failures_non_negative_6468139a',
      }),
      this.dropColumn({ schema: 'public', table: 'Schedule', column: 'failuresInARow' }),
      this.dropCheckConstraint({
        schema: 'public',
        table: 'Workspace',
        constraint: 'Workspace_kind_check_75590232',
      }),
      this.dropCheckConstraint({
        schema: 'public',
        table: 'Workspace',
        constraint: 'Workspace_state_check_3fec0763',
      }),
      this.dropCheckConstraint({
        schema: 'public',
        table: 'Workspace',
        constraint: 'workspace_auto_wakes_non_negative_f2806e18',
      }),
      this.dropCheckConstraint({
        schema: 'public',
        table: 'Workspace',
        constraint: 'workspace_single_trigger_6c68fd02',
      }),
      this.dropColumn({ schema: 'public', table: 'Workspace', column: 'autoWakeLimitedAt' }),
      this.dropColumn({ schema: 'public', table: 'Workspace', column: 'autoWakesInARow' }),
      this.dropColumn({ schema: 'public', table: 'Workspace', column: 'endedAt' }),
      this.dropColumn({ schema: 'public', table: 'Workspace', column: 'kind' }),
      this.dropColumn({ schema: 'public', table: 'Workspace', column: 'prompt' }),
      this.dropColumn({ schema: 'public', table: 'Workspace', column: 'proposalSummary' }),
      this.dropIndex({
        schema: 'public',
        table: 'Workspace',
        index: 'Workspace_eventRuleId_idx_b35b3344',
      }),
      this.dropIndex({
        schema: 'public',
        table: 'Workspace',
        index: 'Workspace_eventRuleId_state_idx_9f3f1643',
      }),
      this.dropColumn({ schema: 'public', table: 'Workspace', column: 'eventRuleId' }),
      this.dropIndex({
        schema: 'public',
        table: 'Workspace',
        index: 'Workspace_one_open_desk_per_project_3f9960aa',
      }),
      this.dropIndex({
        schema: 'public',
        table: 'Workspace',
        index: 'Workspace_proposedByWorkspaceId_idx_379510cb',
      }),
      this.dropColumn({ schema: 'public', table: 'Workspace', column: 'proposedByWorkspaceId' }),
      this.dropIndex({
        schema: 'public',
        table: 'Workspace',
        index: 'Workspace_scheduleId_idx_5a3bfbcb',
      }),
      this.dropIndex({
        schema: 'public',
        table: 'Workspace',
        index: 'Workspace_scheduleId_state_idx_4af886f2',
      }),
      this.dropColumn({ schema: 'public', table: 'Workspace', column: 'scheduleId' }),
      this.setNotNull({ schema: 'public', table: 'Workspace', column: 'userId' }),
      this.addRequiredColumnToEmptyTable({
        schema: 'public',
        table: 'EventRule',
        column: 'userId',
        type: 'uuid',
      }),
      this.addRequiredColumnToEmptyTable({
        schema: 'public',
        table: 'Schedule',
        column: 'userId',
        type: 'uuid',
      }),
      this.removeStoredValue({
        schema: 'public',
        table: 'Workspace',
        column: 'state',
        value: 'proposed',
        codecRef: { codecId: 'pg/text@1' },
        enumValue: { namespaceId: 'public', enum: 'WorkspaceState', member: 'proposed' },
      }),
      this.addCheckConstraint({
        schema: 'public',
        table: 'Workspace',
        constraint: 'Workspace_state_check_43eb9262',
        expression: sql`"state" IN ('queued', 'starting', 'running', 'sleeping', 'asleep', 'failed', 'archived')`,
      }),
      this.createIndex({
        schema: 'public',
        table: 'EventRule',
        index: 'EventRule_userId_idx_a489d58a',
        columns: ['userId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'Schedule',
        index: 'Schedule_userId_idx_a489d58a',
        columns: ['userId'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'EventRule',
        foreignKey: {
          name: 'EventRule_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'restrict',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'Schedule',
        foreignKey: {
          name: 'Schedule_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'restrict',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'Workspace',
        foreignKey: {
          name: 'Workspace_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'restrict',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
