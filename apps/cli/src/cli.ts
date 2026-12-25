import {parseArgs} from 'node:util';
import type {StatusResponse} from '@sofa/contract';
import {fetchStatus} from './api.ts';
import {CliError} from './cli-error.ts';
import {loadApiUrl} from './config.ts';

const HELP = `Usage: sofa <command>

Commands:
  status [--json]  Show the control plane's status

Options:
  -V, --version    Print the CLI's version
  -h, --help       Print this help

The API's URL comes from SOFA_API_URL, or from "apiUrl" in ~/.config/sofa/config.json.`;

/**
 * Runs the command `args` describes, and returns what to print.
 *
 * @throws {CliError} If the command fails.
 */
export async function runCli(args: string[]): Promise<string> {
  const {values, positionals} = parseCliArgs(args);
  if (values.help) {
    return HELP;
  }
  if (values.version) {
    return SOFA_CLI_VERSION;
  }

  const command = positionals.join(' ');
  if (command !== 'status') {
    throw new CliError(command ? `Unknown command: ${command}. See sofa --help` : HELP);
  }
  const status = await fetchStatus(await loadApiUrl());
  return values.json ? JSON.stringify(status, null, 2) : formatStatus(status);
}

function parseCliArgs(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: {type: 'boolean', short: 'h'},
        json: {type: 'boolean'},
        version: {type: 'boolean', short: 'V'},
      },
    });
  } catch (error) {
    // parseArgs only throws errors about the arguments, such as an unknown option
    const reason = error instanceof Error ? error.message : String(error);
    throw new CliError(`${reason}. See sofa --help`);
  }
}

function formatStatus(status: StatusResponse): string {
  return [
    `Version:               ${status.version}`,
    `Minimum CLI version:   ${status.minCliVersion}`,
    `Database:              ${status.database}`,
    `Paused:                ${status.paused ? 'yes' : 'no'}`,
    `Max large workspaces:  ${status.maxLargeWorkspaces}`,
  ].join('\n');
}
