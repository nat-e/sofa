import {serve} from '@hono/node-server';
import type {Hono} from 'hono';
import {createApp} from './app.ts';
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

function parsePort(value: string): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || Number.isNaN(port) || port > 65_535) {
    throw new Error(`Invalid port "${value}": it must be an integer from 0 to 65535`);
  }
  return port;
}

function listen(listener: string, app: Hono, port: string) {
  return serve({fetch: app.fetch, hostname: '0.0.0.0', port: parsePort(port)}, address => {
    log.info('Listening', {listener, port: address.port});
  });
}

const database = new Database(databaseUrl());
const servers = [
  listen('public', createApp('public'), PUBLIC_PORT),
  listen('private', createPrivateApp(database, SOFA_VERSION), PRIVATE_PORT),
  listen('internal', createApp('internal'), INTERNAL_PORT),
];

let isShuttingDown = false;

/**
 * Lets running requests finish, then closes the database, after which Node exits by itself. Does
 * nothing when a shutdown is already running, as when both signals arrive.
 */
async function shutDown(signal: NodeJS.Signals): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  log.info('Shutting down', {signal});

  const closed = servers.map(
    server =>
      new Promise<void>(resolve => {
        server.close(() => {
          resolve();
        });
      }),
  );
  try {
    await Promise.all(closed);
    await database.close();
  } catch (error) {
    log.error('Shutdown failed', {error});
    process.exitCode = 1;
  }
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void shutDown(signal);
  });
}
