import {runCli} from './cli.ts';
import {CliError, PartialFailureError} from './cli-error.ts';

function print(output: string): void {
  // Nothing at all when there is nothing to print, which programs count as no line
  process.stdout.write(output === '' || output.endsWith('\n') ? output : `${output}\n`);
}

try {
  print(await runCli(process.argv.slice(2)));
} catch (error) {
  if (!(error instanceof CliError)) {
    throw error;
  }
  if (error instanceof PartialFailureError) {
    print(error.output);
  }
  console.error(error.message);
  process.exitCode = 1;
}
