import {parseArgs} from 'node:util';
import {formatProjectYaml, type StatusResponse} from '@sofa/contract';
import {fetchProject, fetchProjects, fetchStatus} from './api.ts';
import {CliError} from './cli-error.ts';
import {loadApiUrl} from './config.ts';
import {editProject, formatProjects, newProject} from './projects.ts';
import {processTerminal, type Terminal} from './terminal.ts';

const HELP = `Usage: sofa <command>

Commands:
  status [--json]                      Show the control plane's status
  projects [--json]                    List the projects
  project new [name] [--file <path>]   Create a project in your editor
  project edit <name> [--file <path>]  Change a project in your editor
  project export <name>                Print a project as YAML

Options:
  -f, --file <path>  Read the project's YAML from a file, or from stdin with -
  -V, --version      Print the CLI's version
  -h, --help         Print this help

The editor is $VISUAL, $EDITOR or vi. The API's URL comes from SOFA_API_URL, or from "apiUrl" in
~/.config/sofa/config.json.`;

/**
 * Runs the command `args` describes, and returns what to print.
 *
 * @throws {CliError} If the command fails.
 */
export async function runCli(
  args: string[],
  terminal: Terminal = processTerminal,
): Promise<string> {
  const {values, positionals} = parseCliArgs(args);
  if (values.help) {
    return HELP;
  }
  if (values.version) {
    return SOFA_CLI_VERSION;
  }

  // Only the `project` commands have a second word, and take a name
  const isProject = positionals[0] === 'project';
  const command = (isProject ? positionals.slice(0, 2) : positionals).join(' ');
  const [name, ...extra] = isProject ? positionals.slice(2) : [];
  if (extra.length > 0) {
    throw new CliError(`Too many arguments: ${extra.join(' ')}. See sofa --help`);
  }

  const {json, file} = values;
  switch (command) {
    case 'status': {
      rejectOption('--file', file);
      const status = await fetchStatus(await loadApiUrl());
      return json ? JSON.stringify(status, null, 2) : formatStatus(status);
    }
    case 'projects': {
      rejectOption('--file', file);
      const projects = await fetchProjects(await loadApiUrl());
      return json ? JSON.stringify(projects, null, 2) : formatProjects(projects);
    }
    case 'project new':
      rejectOption('--json', json);
      return newProject(await loadApiUrl(), {name, file}, terminal);
    case 'project edit':
      rejectOption('--json', json);
      return editProject(await loadApiUrl(), {name: requireName(name), file}, terminal);
    case 'project export':
      rejectOption('--json', json);
      rejectOption('--file', file);
      return formatProjectYaml(await fetchProject(await loadApiUrl(), requireName(name)));
    default:
      throw new CliError(command ? `Unknown command: ${command}. See sofa --help` : HELP);
  }
}

function rejectOption(option: string, value: unknown): void {
  if (value !== undefined) {
    throw new CliError(`This command does not take ${option}. See sofa --help`);
  }
}

function requireName(name: string | undefined): string {
  if (!name) {
    throw new CliError('Give the name of a project. See sofa --help');
  }
  return name;
}

function parseCliArgs(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        file: {type: 'string', short: 'f'},
        help: {type: 'boolean', short: 'h'},
        json: {type: 'boolean'},
        version: {type: 'boolean', short: 'V'},
      },
    });
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    // parseArgs only throws errors about the arguments, such as an unknown option
    throw new CliError(`${error.message}. See sofa --help`);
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
