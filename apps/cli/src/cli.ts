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

  const [command, ...rest] = positionals;
  switch (command) {
    case 'status': {
      allowOptions(values, 'json');
      rejectArguments(rest);
      const status = await fetchStatus(await loadApiUrl());
      return values.json ? JSON.stringify(status, null, 2) : formatStatus(status);
    }
    case 'projects': {
      allowOptions(values, 'json');
      rejectArguments(rest);
      const projects = await fetchProjects(await loadApiUrl());
      return values.json ? JSON.stringify(projects, null, 2) : formatProjects(projects);
    }
    case 'project':
      return runProjectCommand(rest, values, terminal);
    case undefined:
      throw new CliError(HELP);
    default:
      throw unknownCommand(command);
  }
}

type CliOptions = ReturnType<typeof parseCliArgs>['values'];

/** Runs the `sofa project` command with this action and project name, and returns what to print. */
async function runProjectCommand(
  [action, name, ...rest]: string[],
  options: CliOptions,
  terminal: Terminal,
): Promise<string> {
  const {file} = options;
  switch (action) {
    case 'new':
      allowOptions(options, 'file');
      rejectArguments(rest);
      return newProject(await loadApiUrl(), {name, file}, terminal);
    case 'edit': {
      allowOptions(options, 'file');
      const project = requireName(name);
      rejectArguments(rest);
      return editProject(await loadApiUrl(), {name: project, file}, terminal);
    }
    case 'export': {
      allowOptions(options);
      const project = requireName(name);
      rejectArguments(rest);
      return formatProjectYaml(await fetchProject(await loadApiUrl(), project));
    }
    default:
      throw unknownCommand(action ? `project ${action}` : 'project');
  }
}

function unknownCommand(command: string): CliError {
  return new CliError(`Unknown command: ${command}. See sofa --help`);
}

/** Throws a `CliError` if the user gave an option the command does not take. */
function allowOptions(options: CliOptions, ...allowed: Array<keyof CliOptions>): void {
  const allowedNames = new Set<string>(allowed);
  const refused = Object.keys(options).find(option => !allowedNames.has(option));
  if (refused !== undefined) {
    throw new CliError(`This command does not take --${refused}. See sofa --help`);
  }
}

/** Throws a `CliError` if arguments are left after those the command takes. */
function rejectArguments(rest: string[]): void {
  if (rest.length > 0) {
    throw new CliError(`Too many arguments: ${rest.join(' ')}. See sofa --help`);
  }
}

function requireName(name?: string): string {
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
