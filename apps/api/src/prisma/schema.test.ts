import {Client} from 'pg';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {databaseUrl} from '../db-url.ts';

const PROJECT_ID = '0197f3a0-0000-7000-8000-000000000001';
const SERVICE_ID = '0197f3a0-0000-7000-8000-000000000002';

let sql: Client;

/** Inserts a row with a new ID, whatever its columns are called. */
async function insert(table: string, row: Record<string, unknown>): Promise<void> {
  const values = {id: crypto.randomUUID(), ...row};
  const columns = Object.keys(values).map(name => `"${name}"`);
  const parameters = columns.map((_, index) => `$${index + 1}`);
  await sql.query(
    `INSERT INTO "${table}" (${columns.join(', ')}) VALUES (${parameters.join(', ')})`,
    Object.values(values),
  );
}

const NOW = new Date();
const PROJECT = {name: 'life', createdAt: NOW, updatedAt: NOW};
const REPO = {projectId: PROJECT_ID, name: 'app', url: 'https://github.com/nat-e/app', position: 0};
const SERVICE = {projectId: PROJECT_ID, name: 'db', image: 'postgres:18'};
const VARIABLE = {serviceId: SERVICE_ID, name: 'A', value: ''};
const MOUNT = {serviceId: SERVICE_ID, path: '/data', folder: 'data'};
const PREVIEW = {projectId: PROJECT_ID, name: 'web', port: 80};

beforeEach(async () => {
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();

  await insert('Project', {id: PROJECT_ID, ...PROJECT});
  await insert('Repo', REPO);
  await insert('Service', {id: SERVICE_ID, ...SERVICE});
  await insert('ServiceVariable', VARIABLE);
  await insert('ServiceMount', MOUNT);
  await insert('Preview', PREVIEW);
});

afterEach(() => sql.end());

it.each([
  ['Project', {...PROJECT, name: 'a', maxWorkspaces: 0}, 'project_max_workspaces_positive'],
  ['Project', {...PROJECT, name: 'a', size: 'medium'}, 'Project_size_check'],
  ['Repo', {...REPO, name: 'a', position: -1}, 'repo_position_non_negative'],
  ['Repo', {...REPO, name: 'a', position: 1, access: 'write'}, 'Repo_access_check'],
  ['Preview', {...PREVIEW, name: 'a', port: 0}, 'preview_port_range'],
  ['Preview', {...PREVIEW, name: 'a', port: 65_536}, 'preview_port_range'],
  ['Project', PROJECT, 'Project_name_key'],
  ['Repo', {...REPO, position: 1}, 'Repo_projectId_name_key'],
  ['Repo', {...REPO, name: 'a'}, 'Repo_projectId_position_key'],
  ['Service', SERVICE, 'Service_projectId_name_key'],
  ['ServiceVariable', VARIABLE, 'ServiceVariable_serviceId_name_key'],
  ['ServiceMount', MOUNT, 'ServiceMount_serviceId_path_key'],
  ['Preview', {...PREVIEW, port: 81}, 'Preview_projectId_name_key'],
  ['Preview', {...PREVIEW, name: 'a'}, 'Preview_projectId_port_key'],
])('refuses the %s %j', async (table, row, constraint) => {
  await expect(insert(table, row)).rejects.toThrow(constraint);
});

it('deletes everything a project has with it', async () => {
  await sql.query('DELETE FROM "Project"');

  for (const table of ['Repo', 'Service', 'ServiceVariable', 'ServiceMount', 'Preview']) {
    const {rowCount} = await sql.query(`SELECT FROM "${table}"`);
    expect(rowCount, table).toBe(0);
  }
});

it('stores no JSON', async () => {
  const {rows} = await sql.query(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND data_type IN ('json', 'jsonb')`,
  );

  expect(rows).toEqual([]);
});
