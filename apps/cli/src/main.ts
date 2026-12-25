import {runCli} from './cli.ts';
import {CliError} from './cli-error.ts';

try {
  console.log(await runCli(process.argv.slice(2)));
} catch (error) {
  if (!(error instanceof CliError)) {
    throw error;
  }
  console.error(error.message);
  process.exitCode = 1;
}
