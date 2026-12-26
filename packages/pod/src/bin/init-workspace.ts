import {parseArgs} from 'node:util';
import {initWorkspace} from '../init-workspace.ts';

const {
  mode,
  prepared,
  dir: folders = [],
  'runtime-dir': runtimeFolders = [],
} = parseArgs({
  options: {
    'mode': {type: 'string'},
    'prepared': {type: 'string'},
    'dir': {type: 'string', multiple: true},
    'runtime-dir': {type: 'string', multiple: true},
  },
}).values;
if (mode !== 'workspace' && mode !== 'prepare') {
  throw new Error('--mode must be workspace or prepare');
}

const startedAt = performance.now();
await initWorkspace({mode, volume: '/workspace', prepared, folders, runtimeFolders});
console.info(`Volume ready after ${Math.round(performance.now() - startedAt)} ms`);
