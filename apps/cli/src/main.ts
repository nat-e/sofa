import {runCli} from './cli.ts';
import {CliError} from './cli-error.ts';

try {
  const output = await runCli(process.argv.slice(2));
  // Nothing at all when there is nothing to print, which programs count as no line
  process.stdout.write(output === '' || output.endsWith('\n') ? output : `${output}\n`);
} catch (error) {
  if (!(error instanceof CliError)) {
    throw error;
  }
  console.error(error.message);
  process.exitCode = 1;
}
