import {serve} from '@hono/node-server';
import type {Hono} from 'hono';
import {createApp, logRequests} from './app.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {log} from './log.ts';
import {createPrivateApp} from './private-app.ts';

const {
  PUBLIC_PORT = '8080',
  PRIVATE_PORT = '8081',
  INTERNAL_PORT = '8082',
  SOFA_VERSION = 'dev',
} = process.env;

function listen(listener: string, app: Hono, port: string) {
  return serve({fetch: app.fetch, hostname: '0.0.0.0', port: Number(port)}, address =>
    log.info('Listening', {listener, port: address.port}),
  );
}

const database = new Database(databaseUrl());
const servers = [
  listen('public', createApp().use(logRequests('public')), PUBLIC_PORT),
  listen('private', createPrivateApp(database, SOFA_VERSION), PRIVATE_PORT),
  listen('internal', createApp().use(logRequests('internal')), INTERNAL_PORT),
];

/** Lets running requests finish, then closes the database, after which Node exits by itself. */
async function shutDown(signal: NodeJS.Signals): Promise<void> {
  log.info('Shutting down', {signal});
  await Promise.all(servers.map(server => new Promise<unknown>(resolve => server.close(resolve))));
  await database.close();
}

process.once('SIGTERM', shutDown);
process.once('SIGINT', shutDown);
