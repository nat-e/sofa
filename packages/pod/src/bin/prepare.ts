import {runPrepare} from '../prepare.ts';
import {SOCKET_PATH} from '../protocol.ts';
import {CommandRunner} from '../run-command.ts';

const runner = new CommandRunner();
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    runner.stop(signal);
  });
}

// Also ends what still waits here, such as a request for a credential that nobody needs anymore
process.exit(await runPrepare({volume: '/workspace', tmp: '/tmp', socket: SOCKET_PATH}, runner));
