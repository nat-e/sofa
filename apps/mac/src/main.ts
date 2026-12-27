import {homedir} from 'node:os';
import {isAbsolute, join} from 'node:path';
import type {MacCpu} from '@sofa/contract';
import {MacApi} from './api.ts';
import {Builder} from './builder.ts';
import {log} from './log.ts';

const {env} = process;
const {SOFA_API_URL = '', SOFA_MAC_FOLDER = join(homedir(), '.local/share/sofa-mac')} = env;
// Builds must not inherit them
delete env.SOFA_API_URL;
delete env.SOFA_MAC_FOLDER;

const url = URL.parse(SOFA_API_URL);
if (url?.protocol !== 'http:' && url?.protocol !== 'https:') {
  throw new Error('SOFA_API_URL must be the http URL of the private listener of sofa-api');
}
// Many build scripts break on others
if (!isAbsolute(SOFA_MAC_FOLDER) || !/^[\w./-]+$/.test(SOFA_MAC_FOLDER)) {
  throw new Error('SOFA_MAC_FOLDER must be an absolute path without spaces');
}

const shutdown = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    log('Stopping', {signal});
    shutdown.abort(new Error('The Mac stopped'));
  });
}
const cpu: MacCpu = process.arch === 'arm64' ? 'arm64' : 'x86_64';
log('Started', {cpu});
const builder = new Builder({
  api: new MacApi(SOFA_API_URL.replace(/\/+$/, ''), shutdown.signal),
  folder: SOFA_MAC_FOLDER,
  cpu,
  signal: shutdown.signal,
});
await builder.run();
