import {parseArgs} from 'node:util';
import {formatProjectYaml, type StatusResponse} from '@sofa/contract';
import {
  changeProjectPause,
  changeSchedulePause,
  createWorkspace,
  deleteProviderLogin,
  deleteSchedule,
  fetchInbox,
  fetchProject,
  fetchProjects,
  fetchProviders,
  fetchSchedules,
  fetchWorkspaces,
  fetchWorkspaceUrls,
  openDesk,
  removeWorkspace,
  retryWorkspace,
  runSchedule,
  sleepWorkspace,
  wakeWorkspace,
} from './api.ts';
import {attachWorkspace} from './attach.ts';
import {REFRESH_COMMAND, runBackgroundRefresh, statusCache, workspacesCache} from './cache.ts';
import {CliError} from './cli-error.ts';
import {loadApiUrl, loadAttachConfig} from './config.ts';
import {connectToWorkspace} from './connect.ts';
import {formatInbox} from './inbox.ts';
import {pickAnyWorkspace} from './picker.ts';
import {runPrepare} from './prepare.ts';
import {editProject, formatProjects, newProject} from './projects.ts';
import {formatLogin, formatProviders, logInToProvider, parseProvider} from './providers.ts';
import {
  createScheduleWithPrompt,
  editSchedule,
  formatSchedules,
  readPromptOptions,
  resolveScheduleId,
  scheduleRef,
} from './schedules.ts';
import {syncAllWorkspaces, syncOneWorkspace} from './sync.ts';
import {processTerminal, type Terminal} from './terminal.ts';
import {
  formatDesk,
  formatNewWorkspace,
  formatWorkspaces,
  formatWorkspacesTsv,
  formatWorkspaceUrls,
  unattachableReason,
} from './workspaces.ts';

const HELP = `Usage: sofa <command>

Commands:
  status [--live] [--json]             Show the control plane's status
  inbox [--json]                       List what needs you, most urgent first
  providers [--json]                   List the model subscriptions, and the state of their logins
  login <provider> [--no-browser]      Sign in to a model subscription for all workspaces
      [--json]
  logout <provider> [--json]           Take a model subscription from all workspaces
  pause <project> [--json]             Keep a project from starting workspaces
  resume <project> [--json]            Let a project start workspaces again
  projects [--json]                    List the projects
  project new [name] [--file <path>]   Create a project in your editor
  project edit <name> [--file <path>]  Change a project in your editor
  project export <name>                Print a project as YAML
  prepare <project> [--fresh]          Prepare the copy that new workspaces of a project start from
      [--wait] [--json]
  new <project> [brief...]             Create a workspace, with a first message for Pi
      [--name <name>] [--json]
  desk <project> [--ssh]               Open the desk of a project, for questions and planning, or
      [--no-attach] [--json]           create it
  ls [--all] [--live]                  List the workspaces
      [--tsv | --json]
  attach [--ssh] [workspace]           Open a workspace in tmux, or pick one with fzf
  urls [workspace] [--json]            Print the secret URLs of a workspace's previews
  sleep <workspace> [--json]           Put a workspace to sleep, and keep its files
  wake <workspace> [--json]            Start a workspace that sleeps again
  sync [workspace] [--all] [--json]    Apply the latest dotfiles to a workspace, or pick one with fzf
  retry <workspace> [--json]           Start a failed workspace again, with its files
  rm <workspace> [--json]              Remove a workspace, with its files
  schedules [--project <name>]         List the schedules, whose prompts run regularly
      [--json]
  schedules new <project> <name>       Create a schedule, with its prompt from your editor if missing
      --cron <expression> [--tz <zone>]
      [--prompt <text> | --file <path>] [--json]
  schedules edit <schedule>            Change a schedule, in your editor without options
      [--name <name>] [--cron <expression>] [--tz <zone>]
      [--prompt <text> | --file <path>] [--json]
  schedules pause <schedule> [--json]  Keep a schedule from starting jobs
  schedules resume <schedule>          Let a schedule start jobs again, and forget its failures
      [--json]
  schedules rm <schedule> [--json]     Delete a schedule
  schedules run <schedule> [--json]    Start a job of a schedule now

A <provider> is anthropic, openai or google.

A <schedule> is its name, <project>/<name> if projects share that name, or its ID.

Options:
      --name <name>     Name the workspace, instead of after its brief, or rename the schedule
      --cron <expr>     Start a job at these times: 5 numeric fields, such as "0 9 * * 1-5"
      --tz <zone>       Read them in this time zone, such as Europe/Paris, instead of UTC
      --prompt <text>   Give Pi this text in each job
      --project <name>  List only the schedules of this project
      --all             List the removed workspaces too, or sync all that run
      --ssh             Connect with SSH instead of mosh, to see images and hidden links
      --fresh           Prepare from nothing, instead of from the previous copy
      --no-attach       Only create or wake the desk
      --no-browser      Only print the address where to sign in, such as over SSH
      --wait            Wait until the copy is ready
      --json            Print JSON
      --tsv             Print a line for each workspace with tabs between fields, most urgent first
      --live            Wait for the API, instead of printing its last known answer
  -f, --file <path>     Read the project's YAML or the prompt from a file, or from stdin with -
  -V, --version         Print the CLI's version
  -h, --help            Print this help

"status" and "ls --tsv" print the last known answer at once, and refresh it in the background.

The editor is $VISUAL, $EDITOR or vi. The API's URL comes from SOFA_API_URL, or from "apiUrl" in
~/.config/sofa/config.json. SOFA_SSH_HOST, SOFA_SSH_PORT, SOFA_SSH_USER and SOFA_SSH_IDENTITY_FILE,
or "sshHost", "sshPort", "sshUser" and "sshIdentityFile" there, change how attach connects.`;

/**
 * Runs the command `args` describes, and returns what to print.
 *
 * @throws {PartialFailureError} If a part of the command fails, with what to print all the same.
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
      allowOptions(values, 'json', 'live');
      rejectArguments(rest);
      const apiUrl = await loadApiUrl();
      const cached = values.live ? undefined : await statusCache.read(apiUrl);
      if (cached) {
        await statusCache.refreshInBackground(apiUrl);
        const {status, fetchedAt} = cached;
        return values.json
          ? JSON.stringify({...status, cached: true, fetchedAt}, null, 2)
          : formatStatus(status, fetchedAt);
      }
      const status = await statusCache.fetch(apiUrl);
      return values.json ? JSON.stringify(status, null, 2) : formatStatus(status);
    }
    case 'inbox': {
      allowOptions(values, 'json');
      rejectArguments(rest);
      const inbox = await fetchInbox(await loadApiUrl());
      return values.json ? JSON.stringify(inbox, null, 2) : formatInbox(inbox);
    }
    case 'providers': {
      allowOptions(values, 'json');
      rejectArguments(rest);
      const providers = await fetchProviders(await loadApiUrl());
      return values.json ? JSON.stringify(providers, null, 2) : formatProviders(providers);
    }
    case 'login': {
      allowOptions(values, 'json', 'no-browser');
      const [name, ...others] = rest;
      const provider = parseProvider(name);
      rejectArguments(others);
      const opensBrowser = !values['no-browser'];
      const status = await logInToProvider(await loadApiUrl(), provider, {opensBrowser}, terminal);
      return values.json ? JSON.stringify(status, null, 2) : formatLogin(status);
    }
    case 'logout': {
      allowOptions(values, 'json');
      const [name, ...others] = rest;
      const provider = parseProvider(name);
      rejectArguments(others);
      const status = await deleteProviderLogin(await loadApiUrl(), provider);
      return values.json
        ? JSON.stringify(status, null, 2)
        : `Logged out of ${provider}. Running workspaces updated.`;
    }
    case 'pause':
    case 'resume': {
      allowOptions(values, 'json');
      const [name, ...others] = rest;
      const required = requireName(name, 'project');
      rejectArguments(others);
      const verb = command === 'pause' ? 'Paused' : 'Resumed';
      const project = await changeProjectPause(await loadApiUrl(), required, command);
      return values.json ? JSON.stringify(project, null, 2) : `${verb} project ${project.name}`;
    }
    case 'projects': {
      allowOptions(values, 'json');
      rejectArguments(rest);
      const projects = await fetchProjects(await loadApiUrl());
      return values.json ? JSON.stringify(projects, null, 2) : formatProjects(projects);
    }
    case 'prepare': {
      allowOptions(values, 'fresh', 'json', 'wait');
      const [name, ...others] = rest;
      const project = requireName(name, 'project');
      rejectArguments(others);
      return runPrepare(await loadApiUrl(), project, {
        fresh: values.fresh ?? false,
        wait: values.wait ?? false,
        format: values.json ? 'json' : 'text',
      });
    }
    case 'new': {
      allowOptions(values, 'name', 'json');
      const [name, ...brief] = rest;
      const project = requireName(name, 'project');
      const apiUrl = await loadApiUrl();
      const workspace = await createWorkspace(apiUrl, {
        project,
        name: values.name,
        prompt: brief.join(' ').trim() || undefined,
      });
      await workspacesCache.upsert(apiUrl, workspace);
      return values.json ? JSON.stringify(workspace, null, 2) : formatNewWorkspace(workspace);
    }
    case 'desk': {
      allowOptions(values, 'json', 'no-attach', 'ssh');
      const [name, ...others] = rest;
      const project = requireName(name, 'project');
      rejectArguments(others);
      const attaches = !values['no-attach'] && !values.json;
      if (values.ssh && !attaches) {
        throw new CliError('--ssh only works without --no-attach and --json. See sofa --help');
      }
      const apiUrl = await loadApiUrl();
      const desk = await openDesk(apiUrl, project);
      await workspacesCache.upsert(apiUrl, desk);
      if (!attaches) {
        return values.json ? JSON.stringify(desk, null, 2) : formatDesk(desk);
      }
      // Before it enters a local session that a desk which failed may have left
      const problem = unattachableReason(desk);
      if (problem !== null) {
        const hint =
          desk.state === 'failed'
            ? `\nStart it again with "sofa retry ${desk.name}", or remove it with "sofa rm ${desk.name}"`
            : '';
        throw new CliError(`${problem}${hint}`);
      }
      await attachWorkspace({workspace: desk.name, useSsh: values.ssh ?? false}, terminal);
      return '';
    }
    case 'ls': {
      allowOptions(values, 'all', 'json', 'live', 'tsv');
      rejectArguments(rest);
      if (values.tsv && values.json) {
        throw new CliError('Choose --tsv or --json. See sofa --help');
      }
      const apiUrl = await loadApiUrl();
      // The cache does not have the removed workspaces
      if (values.tsv && !values.all && !values.live) {
        await workspacesCache.refreshInBackground(apiUrl);
        const cached = await workspacesCache.read(apiUrl);
        return cached ? formatWorkspacesTsv(cached) : '';
      }
      const workspaces = values.all
        ? await fetchWorkspaces(apiUrl, {includeArchived: true})
        : await workspacesCache.fetch(apiUrl);
      if (values.json) {
        return JSON.stringify(workspaces, null, 2);
      }
      return values.tsv ? formatWorkspacesTsv(workspaces) : formatWorkspaces(workspaces);
    }
    case 'attach': {
      allowOptions(values, 'ssh');
      const [workspace, ...others] = rest;
      rejectArguments(others);
      await attachWorkspace({workspace, useSsh: values.ssh ?? false}, terminal);
      return '';
    }
    case 'urls': {
      allowOptions(values, 'json');
      const [given, ...others] = rest;
      rejectArguments(others);
      const apiUrl = await loadApiUrl();
      const workspace = given ?? (await pickAnyWorkspace(apiUrl, terminal));
      if (workspace === null) {
        return '';
      }
      // Never in the cache, as the URLs are secrets
      const urls = await fetchWorkspaceUrls(apiUrl, workspace);
      return values.json ? JSON.stringify(urls, null, 2) : formatWorkspaceUrls(urls);
    }
    // Runs in the local tmux session that attach creates, so the help leaves it out
    case '_connect': {
      allowOptions(values, 'ssh');
      const [workspace, ...others] = rest;
      const name = requireName(workspace, 'workspace');
      rejectArguments(others);
      const {apiUrl, ssh} = await loadAttachConfig();
      await connectToWorkspace({apiUrl, target: ssh, name, useSsh: values.ssh ?? false}, terminal);
      return '';
    }
    case 'retry': {
      allowOptions(values, 'json');
      const [name, ...others] = rest;
      const required = requireName(name, 'workspace');
      rejectArguments(others);
      const apiUrl = await loadApiUrl();
      const workspace = await retryWorkspace(apiUrl, required);
      await workspacesCache.upsert(apiUrl, workspace);
      return values.json
        ? JSON.stringify(workspace, null, 2)
        : `Retrying workspace ${workspace.name} (state: ${workspace.state})`;
    }
    case 'rm': {
      allowOptions(values, 'json');
      const [name, ...others] = rest;
      const required = requireName(name, 'workspace');
      rejectArguments(others);
      const apiUrl = await loadApiUrl();
      const workspace = await removeWorkspace(apiUrl, required);
      await workspacesCache.remove(apiUrl, workspace.id);
      return values.json
        ? JSON.stringify(workspace, null, 2)
        : `Removed workspace ${workspace.name}`;
    }
    case 'sleep': {
      allowOptions(values, 'json');
      const [name, ...others] = rest;
      const required = requireName(name, 'workspace');
      rejectArguments(others);
      const apiUrl = await loadApiUrl();
      const workspace = await sleepWorkspace(apiUrl, required);
      await workspacesCache.upsert(apiUrl, workspace);
      if (values.json) {
        return JSON.stringify(workspace, null, 2);
      }
      return workspace.state === 'asleep'
        ? `Workspace ${workspace.name} is already asleep`
        : `Sleeping workspace ${workspace.name}`;
    }
    case 'wake': {
      allowOptions(values, 'json');
      const [name, ...others] = rest;
      const required = requireName(name, 'workspace');
      rejectArguments(others);
      const apiUrl = await loadApiUrl();
      const workspace = await wakeWorkspace(apiUrl, required);
      await workspacesCache.upsert(apiUrl, workspace);
      if (values.json) {
        return JSON.stringify(workspace, null, 2);
      }
      return workspace.state === 'running'
        ? `Workspace ${workspace.name} is already running`
        : `Waking workspace ${workspace.name} (state: ${workspace.state})`;
    }
    case 'sync': {
      allowOptions(values, 'all', 'json');
      const [workspace, ...others] = rest;
      rejectArguments(others);
      const format = values.json ? 'json' : 'text';
      if (!values.all) {
        return syncOneWorkspace(await loadApiUrl(), {workspace, format}, terminal);
      }
      if (workspace !== undefined) {
        throw new CliError('Give a workspace or --all, not both. See sofa --help');
      }
      return syncAllWorkspaces(await loadApiUrl(), format);
    }
    case REFRESH_COMMAND: {
      allowOptions(values);
      await runBackgroundRefresh(rest);
      return '';
    }
    case 'project':
      return runProjectCommand(rest, values, terminal);
    case 'schedules':
      return runSchedulesCommand(rest, values, terminal);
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
      const project = requireName(name, 'project');
      rejectArguments(rest);
      return editProject(await loadApiUrl(), {name: project, file}, terminal);
    }
    case 'export': {
      allowOptions(options);
      const project = requireName(name, 'project');
      rejectArguments(rest);
      return formatProjectYaml(await fetchProject(await loadApiUrl(), project));
    }
    default:
      throw unknownCommand(action ? `project ${action}` : 'project');
  }
}

/** Runs the `sofa schedules` command with this action and arguments, and returns what to print. */
async function runSchedulesCommand(
  [action = 'list', ...args]: string[],
  options: CliOptions,
  terminal: Terminal,
): Promise<string> {
  const print = (value: object, text: string) =>
    options.json ? JSON.stringify(value, null, 2) : text;
  /** Returns the API's URL and the ID of the schedule that the only argument refers to. */
  const requireSchedule = async (): Promise<[apiUrl: string, id: string]> => {
    const [ref, ...rest] = args;
    const required = requireName(ref, 'schedule');
    rejectArguments(rest);
    const apiUrl = await loadApiUrl();
    return [apiUrl, await resolveScheduleId(apiUrl, required)];
  };

  switch (action) {
    case 'list': {
      allowOptions(options, 'json', 'project');
      rejectArguments(args);
      const schedules = await fetchSchedules(await loadApiUrl(), options.project);
      return print(schedules, formatSchedules(schedules));
    }
    case 'new': {
      allowOptions(options, 'cron', 'file', 'json', 'prompt', 'tz');
      const [projectName, scheduleName, ...rest] = args;
      const project = requireName(projectName, 'project');
      const name = requireName(scheduleName, 'schedule');
      rejectArguments(rest);
      const {cron, tz: timeZone = 'UTC'} = options;
      if (cron === undefined) {
        throw new CliError('Say when to run it with --cron, such as --cron "0 9 * * *"');
      }
      const promptSource = readPromptOptions(options);
      const schedule = await createScheduleWithPrompt(
        await loadApiUrl(),
        {project, name, cron, timeZone},
        promptSource,
        terminal,
      );
      return schedule
        ? print(schedule, `Created schedule ${scheduleRef(schedule)}`)
        : 'Aborted; no schedule created.';
    }
    case 'edit': {
      allowOptions(options, 'cron', 'file', 'json', 'name', 'prompt', 'tz');
      const promptSource = readPromptOptions(options);
      const [apiUrl, id] = await requireSchedule();
      const {name, cron, tz: timeZone} = options;
      const schedule = await editSchedule(
        apiUrl,
        id,
        {name, cron, timeZone},
        promptSource,
        terminal,
      );
      return schedule
        ? print(schedule, `Updated schedule ${scheduleRef(schedule)}`)
        : 'No changes made.';
    }
    case 'pause':
    case 'resume': {
      allowOptions(options, 'json');
      const [apiUrl, id] = await requireSchedule();
      const schedule = await changeSchedulePause(apiUrl, id, action);
      return print(
        schedule,
        `${action === 'pause' ? 'Paused' : 'Resumed'} schedule ${scheduleRef(schedule)}`,
      );
    }
    case 'rm': {
      allowOptions(options, 'json');
      const [apiUrl, id] = await requireSchedule();
      const schedule = await deleteSchedule(apiUrl, id);
      return print(schedule, `Removed schedule ${scheduleRef(schedule)}`);
    }
    case 'run': {
      allowOptions(options, 'json');
      const [apiUrl, id] = await requireSchedule();
      const workspace = await runSchedule(apiUrl, id);
      await workspacesCache.upsert(apiUrl, workspace);
      return print(workspace, formatNewWorkspace(workspace));
    }
    default:
      throw unknownCommand(`schedules ${action}`);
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

function requireName(
  name: string | undefined,
  resource: 'project' | 'schedule' | 'workspace',
): string {
  if (!name) {
    throw new CliError(`Give the name of a ${resource}. See sofa --help`);
  }
  return name;
}

function parseCliArgs(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        'all': {type: 'boolean'},
        'cron': {type: 'string'},
        'file': {type: 'string', short: 'f'},
        'fresh': {type: 'boolean'},
        'help': {type: 'boolean', short: 'h'},
        'json': {type: 'boolean'},
        'live': {type: 'boolean'},
        'name': {type: 'string'},
        'no-attach': {type: 'boolean'},
        'no-browser': {type: 'boolean'},
        'project': {type: 'string'},
        'prompt': {type: 'string'},
        'ssh': {type: 'boolean'},
        'tsv': {type: 'boolean'},
        'tz': {type: 'string'},
        'version': {type: 'boolean', short: 'V'},
        'wait': {type: 'boolean'},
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

/** Returns the status, with the time of the API's answer if it comes from the cache. */
function formatStatus(status: StatusResponse, fetchedAt?: string): string {
  return [
    `Version:               ${status.version}`,
    `Minimum CLI version:   ${status.minCliVersion}`,
    `Database:              ${status.database}`,
    ...(fetchedAt === undefined ? [] : [`Cached:                ${fetchedAt}`]),
  ].join('\n');
}
