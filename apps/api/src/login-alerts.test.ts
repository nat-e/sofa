import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {projectConfig} from '../test/fixtures.ts';
import type {Alert} from './alerts.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {GITHUB_SERVICE} from './github-oauth.ts';
import {LoginAlerts} from './login-alerts.ts';
import {createProject} from './project-store.ts';

const USER_ID = '0197f3a0-0000-7000-8000-000000000001';
const ALERT: Alert = {kind: 'provider_login', provider: 'github'};

let database: Database;
let sent: Alert[];
let alerts: LoginAlerts;

beforeEach(() => {
  database = new Database(databaseUrl());
  sent = [];
  alerts = new LoginAlerts(database, {
    notify(alert) {
      sent.push(alert);
    },
    drain: () => Promise.resolve(),
  });
});

afterEach(async () => {
  await database.close();
});

it('alerts once for needs that come at the same time, without a query for later ones', async () => {
  await Promise.all([
    alerts.notify(USER_ID, GITHUB_SERVICE),
    alerts.notify(USER_ID, GITHUB_SERVICE),
  ]);
  const run = vi.spyOn(database, 'run');
  await alerts.notify(USER_ID, GITHUB_SERVICE);

  expect(sent).toEqual([ALERT]);
  expect(run).not.toHaveBeenCalled();
});

it('does not alert if the user signs in meanwhile, but at the next need', async () => {
  const notified = alerts.notify(USER_ID, GITHUB_SERVICE);
  alerts.forget(USER_ID, GITHUB_SERVICE);
  await notified;
  expect(sent).toEqual([]);

  await alerts.notify(USER_ID, GITHUB_SERVICE);
  expect(sent).toEqual([ALERT]);
});

it('alerts at the next need if the database failed', async () => {
  vi.spyOn(database, 'run').mockRejectedValueOnce(new Error('No database'));
  await expect(alerts.notify(USER_ID, GITHUB_SERVICE)).rejects.toThrow('No database');

  await alerts.notify(USER_ID, GITHUB_SERVICE);
  expect(sent).toEqual([ALERT]);
});

it('alerts about a Metorial once a project has it', async () => {
  const metorialUrl = 'https://metorial.example/connect/life';
  await alerts.notify(USER_ID, metorialUrl);
  expect(sent).toEqual([]);

  await createProject(database, projectConfig({name: 'life', metorialUrl}));
  await alerts.notify(USER_ID, metorialUrl);
  expect(sent).toEqual([{...ALERT, provider: 'metorial life'}]);
});
