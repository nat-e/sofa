import {parseArgs} from 'node:util';
import {
  formatProjectYaml,
  formatSettingsYaml,
  formatWorkspaceState,
  type StatusResponse,
  type Workspace,
  WorkspaceNameSchema,
} from '@sofa/contract';
import {
  changeEventRulePause,
  changeProjectPause,
  changeSchedulePause,
  createWorkspace,
  deleteEventRule,
  deleteLogin,
  deleteProject,
  deleteProviderLogin,
  deleteSchedule,
  fetchEventRules,
  fetchInbox,
  fetchProject,
  fetchProjects,
  fetchProviders,
  fetchSchedules,
  fetchSettings,
  fetchWorkspaces,
  fetchWorkspaceUrls,
  removeWorkspace,
  restartWorkspace,
  retryWorkspace,
  runSchedule,
  sendEvent,
  sleepWorkspace,
  wakeWorkspace,
} from './api.ts';
import {attachWorkspace} from './attach.ts';
import {REFRESH_COMMAND, runBackgroundRefresh, statusCache, workspacesCache} from './cache.ts';
import {CliError} from './cli-error.ts';
import {loadApiUrl, loadAttachConfig} from './config.ts';
import {connectToWorkspace} from './connect.ts';
import {describeEventResult, readLinkOption} from './events.ts';
import {formatInbox} from './inbox.ts';
import {pickAnyWorkspace} from './picker.ts';
import {runPrepare} from './prepare.ts';
import {editProject, formatProjects, newProject} from './projects.ts';
import {
  findLogins,
  formatLogin,
  formatLoginPage,
  formatLogout,
  formatProviders,
  logInToProvider,
  openAwaitedLoginPage,
  openLoginPage,
  parseLoginTarget,
} from './providers.ts';
import {
  createEventRuleWithPrompt,
  describeEventRule,
  editEventRule,
  formatEventRules,
  parseEventSource,
} from './rules.ts';
import {
  createScheduleWithPrompt,
  editSchedule,
  formatSchedules,
  resolveScheduleId,
  scheduleRef,
} from './schedules.ts';
import {runSecrets} from './secrets.ts';
import {editSettings} from './settings.ts';
import {processTerminal, type Terminal} from './terminal.ts';
import {readText, readTextOptions} from './text-source.ts';
import {
  formatNewWorkspace,
  formatWorkspaces,
  formatWorkspacesTsv,
  formatWorkspaceUrls,
} from './workspaces.ts';

const HELP = `Usage: sofa <command>

Commands:
  status [--live] [--json]             Show the control plane's status
  settings [--json]                    Print your settings, for the workspaces that you start
  settings edit [--file <path>]        Change your settings in your editor
  inbox [--json]                       List what needs you, most urgent first
  providers [--json]                   List the model subscriptions, GitHub and the Metorial of projects,
                                       and the state of their logins
  login <provider> [--no-browser]      Sign in to a model subscription for all workspaces, or to github or
      [--json]                         "metorial <project>" for yours
  logout <provider> [--json]           Take a model subscription from all workspaces, or github or
                                       "metorial <project>" from yours
  pause <project> [--json]             Keep a project from starting workspaces
  resume <project> [--json]            Let a project start workspaces again
  projects [--json]                    List the projects
  project new [name] [--file <path>]   Create a project in your editor
  project edit <name> [--file <path>]  Change a project in your editor
  project export <name>                Print a project as YAML
  project rm <name>                    Delete a project whose workspaces are all removed
  secrets ls <project> [--json]        List the names of a project's secrets
  secrets set <project> <name>         Set a secret of a project, which its workspaces then have as a
      [--json]                         variable. Asks for the value, or reads it from stdin
  secrets rm <project> <name>          Delete a secret of a project
      [--json]
  prepare <project> [--fresh]          Prepare the copy that new workspaces of a project start from
      [--wait] [--json]
  new <project> [name]                 Create a workspace, named after its project by default
      [--name <name>] [--link <link>] [--no-browser] [--json]
  ls [--all] [--live]                  List the workspaces
      [--tsv | --json]
  attach [--ssh] [--no-browser]        Open a workspace in tmux, or pick one with fzf
      [workspace]
  urls [workspace] [--json]            Print the secret URLs of a workspace's previews
  sleep <workspace> [--json]           Put a workspace to sleep, and keep its files
  wake <workspace> [--no-browser]      Start a workspace that sleeps again
      [--json]
  restart <workspace> [--no-browser]   Start a workspace again with its files, for it to get the latest
      [--json]                         settings and secrets
  retry <workspace> [--no-browser]     Start a failed workspace again, with its files
      [--json]
  rm <workspace> [--json]              Remove a workspace, with its files
  schedules [--project <name>]         List the schedules, which start workspaces regularly
      [--json]
  schedules new <project> <name>       Create a schedule, with its prompt from your editor if missing
      --cron <expression> [--tz <zone>]
      [--prompt <text> | --file <path>] [--json]
  schedules edit <schedule>            Change a schedule, in your editor without options
      [--name <name>] [--cron <expression>] [--tz <zone>]
      [--prompt <text> | --file <path>] [--json]
  schedules pause <schedule> [--json]  Keep a schedule from running by itself
  schedules resume <schedule>          Let a schedule run by itself again
      [--json]
  schedules rm <schedule> [--json]     Delete a schedule
  schedules run <schedule>             Run a schedule now, in a new workspace
      [--no-browser] [--json]
  rules [--project <name>] [--json]    List the event rules, which start a workspace for an event that
                                       no other one is about
  rules new <project>                  Create an event rule, with its prompt from your editor if
      --source <source> --event <type> missing
      [--label <label>]
      [--prompt <text> | --file <path>] [--json]
  rules edit <rule>                    Change an event rule, in your editor without options
      [--source <source>] [--event <type>] [--label <label> | --clear-label]
      [--prompt <text> | --file <path>] [--json]
  rules pause <rule> [--json]          Keep an event rule from matching events
  rules resume <rule> [--json]         Let an event rule match again
  rules rm <rule> [--json]             Delete an event rule
  event <source> <type>                Send an event, to the workspace with its link or to the rules
      --title <text> [--link <ID>]
      [--project <name>] [--label <label>] [--body <text> | --file <path>]
      [--url <url>] [--author <name>] [--id <ID>] [--json]

A <provider> is anthropic, openai, google, github or "metorial <project>".

A <schedule> is its name, <project>/<name> if projects share that name, or its ID.

A <rule> is its ID. A <source> is github, linear, sentry or custom. The <type> of an event is such as
issue.created.

A <link> is the URL of a pull request or issue on GitHub or Linear, or <source>:<ID>. The events about
it go to the workspace.

Options:
      --name <name>     Name the workspace, like the argument, or rename the schedule
      --cron <expr>     Run it at these times: 5 numeric fields, such as "0 9 * * 1-5"
      --tz <zone>       Read them in this time zone, such as Europe/Paris, instead of UTC
      --prompt <text>   The first message to Pi in each workspace, before the event if there is one
      --project <name>  List only the schedules or rules of this project, or only use its rules
      --link <link>     Send the events about this to the workspace. Can be repeated
      --label <label>   Only match events with this label, or send one. An event can have several
      --clear-label     Match events whatever their labels
      --id <ID>         Count events with the same ID once
      --all             List the removed workspaces too
      --ssh             Connect with SSH instead of mosh, to see images and hidden links
      --fresh           Prepare from nothing, instead of from the previous copy
      --no-browser      Only print the address where to sign in, such as over SSH
      --wait            Wait until the copy is ready
      --json            Print JSON
      --tsv             Print a line for each workspace with tabs between fields, most urgent first
      --live            Wait for the API, instead of printing its last known answer
  -f, --file <path>     Read the YAML of the project or the settings, the prompt or the body from a
                        file, or from stdin with -
  -V, --version         Print the CLI's version
  -h, --help            Print this help

A workspace only starts once its user has signed in to the Metorial of its project, if it has one. "new",
"wake", "restart", "retry", "attach" and "schedules run" open the page for that, except with --json.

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
    case 'settings': {
      const [action, ...others] = rest;
      rejectArguments(others);
      if (action === 'edit') {
        allowOptions(values, 'file');
        return editSettings(await loadApiUrl(), values.file, terminal);
      }
      if (action !== undefined) {
        throw unknownCommand(`settings ${action}`);
      }
      allowOptions(values, 'json');
      const answer = await fetchSettings(await loadApiUrl());
      return values.json ? JSON.stringify(answer, null, 2) : formatSettingsYaml(answer.settings);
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
      const apiUrl = await loadApiUrl();
      const [providers, logins] = await Promise.all([fetchProviders(apiUrl), findLogins(apiUrl)]);
      return values.json
        ? JSON.stringify({...providers, logins}, null, 2)
        : formatProviders(providers, logins);
    }
    case 'login': {
      allowOptions(values, 'json', 'no-browser');
      const target = parseLoginTarget(rest);
      const opensBrowser = !values['no-browser'];
      if (target.kind === 'service') {
        const login = await openLoginPage(await loadApiUrl(), target.service, {opensBrowser});
        return values.json ? JSON.stringify(login, null, 2) : formatLoginPage(login);
      }
      const status = await logInToProvider(
        await loadApiUrl(),
        target.provider,
        {opensBrowser},
        terminal,
      );
      return values.json ? JSON.stringify(status, null, 2) : formatLogin(status);
    }
    case 'logout': {
      allowOptions(values, 'json');
      const target = parseLoginTarget(rest);
      if (target.kind === 'service') {
        const login = await deleteLogin(await loadApiUrl(), target.service);
        return values.json ? JSON.stringify(login, null, 2) : formatLogout(login);
      }
      const status = await deleteProviderLogin(await loadApiUrl(), target.provider);
      return values.json
        ? JSON.stringify(status, null, 2)
        : `Logged out of ${target.provider}. Running workspaces updated.`;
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
      allowOptions(values, 'name', 'json', 'link', 'no-browser');
      const [projectName, nameArgument, ...others] = rest;
      const project = requireName(projectName, 'project');
      rejectArguments(others);
      const name = readWorkspaceName(nameArgument, values.name);
      const links = values.link?.map(ref => readLinkOption(ref));
      const apiUrl = await loadApiUrl();
      const workspace = await createWorkspace(apiUrl, {project, name, links});
      return finishLaunch(apiUrl, workspace, formatNewWorkspace(workspace), values);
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
      allowOptions(values, 'no-browser', 'ssh');
      const [workspace, ...others] = rest;
      rejectArguments(others);
      const useSsh = values.ssh ?? false;
      await attachWorkspace({workspace, useSsh, opensBrowser: !values['no-browser']}, terminal);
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
      allowOptions(values, 'no-browser', 'ssh');
      const [workspace, ...others] = rest;
      const name = requireName(workspace, 'workspace');
      rejectArguments(others);
      const {apiUrl, ssh} = await loadAttachConfig();
      const useSsh = values.ssh ?? false;
      const opensBrowser = !values['no-browser'];
      await connectToWorkspace({apiUrl, target: ssh, name, useSsh, opensBrowser}, terminal);
      return '';
    }
    case 'retry': {
      allowOptions(values, 'json', 'no-browser');
      const [name, ...others] = rest;
      const required = requireName(name, 'workspace');
      rejectArguments(others);
      const apiUrl = await loadApiUrl();
      const workspace = await retryWorkspace(apiUrl, required);
      const result = `Retrying workspace ${workspace.name} (state: ${formatWorkspaceState(workspace)})`;
      return finishLaunch(apiUrl, workspace, result, values);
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
      allowOptions(values, 'json', 'no-browser');
      const [name, ...others] = rest;
      const required = requireName(name, 'workspace');
      rejectArguments(others);
      const apiUrl = await loadApiUrl();
      const workspace = await wakeWorkspace(apiUrl, required);
      const result =
        workspace.state === 'running'
          ? `Workspace ${workspace.name} is already running`
          : `Waking workspace ${workspace.name} (state: ${formatWorkspaceState(workspace)})`;
      return finishLaunch(apiUrl, workspace, result, values);
    }
    case 'restart': {
      allowOptions(values, 'json', 'no-browser');
      const [name, ...others] = rest;
      const required = requireName(name, 'workspace');
      rejectArguments(others);
      const apiUrl = await loadApiUrl();
      const workspace = await restartWorkspace(apiUrl, required);
      const state = formatWorkspaceState(workspace);
      const result =
        workspace.state === 'queued'
          ? `Workspace ${workspace.name} gets the change when it starts (state: ${state})`
          : `Restarting workspace ${workspace.name} (state: ${state})`;
      return finishLaunch(apiUrl, workspace, result, values);
    }
    case REFRESH_COMMAND: {
      allowOptions(values);
      await runBackgroundRefresh(rest);
      return '';
    }
    case 'project':
      return runProjectCommand(rest, values, terminal);
    case 'secrets':
      allowOptions(values, 'json');
      return runSecrets(rest, values.json ? 'json' : 'text', terminal);
    case 'schedules':
      return runSchedulesCommand(rest, values, terminal);
    case 'rules':
      return runRulesCommand(rest, values, terminal);
    case 'event':
      return runEventCommand(rest, values, terminal);
    case undefined:
      throw new CliError(HELP);
    default:
      throw unknownCommand(command);
  }
}

type CliOptions = ReturnType<typeof parseCliArgs>['values'];

/**
 * Keeps a workspace that the user launched in the cache, and returns what to print: the workspace with
 * --json, or else `result`. Without --json, also opens the page of the login that it waits for, if it does,
 * and says so.
 */
async function finishLaunch(
  apiUrl: string,
  workspace: Workspace,
  result: string,
  options: CliOptions,
): Promise<string> {
  await workspacesCache.upsert(apiUrl, workspace);
  if (options.json) {
    return JSON.stringify(workspace, null, 2);
  }
  if (!workspace.waitsForLogin) {
    return result;
  }
  const opensBrowser = !options['no-browser'];
  return `${result}\n\n${await openAwaitedLoginPage(apiUrl, workspace, {opensBrowser})}`;
}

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
    case 'rm': {
      allowOptions(options);
      const project = requireName(name, 'project');
      rejectArguments(rest);
      await deleteProject(await loadApiUrl(), project);
      return `Removed project ${project}`;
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
      const {cron, tz: timeZone = 'UTC', prompt, file} = options;
      if (cron === undefined) {
        throw new CliError('Say when to run it with --cron, such as --cron "0 9 * * *"');
      }
      const promptSource = readTextOptions('prompt', prompt, file);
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
      const promptSource = readTextOptions('prompt', options.prompt, options.file);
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
      allowOptions(options, 'json', 'no-browser');
      const [apiUrl, id] = await requireSchedule();
      const workspace = await runSchedule(apiUrl, id);
      return finishLaunch(apiUrl, workspace, formatNewWorkspace(workspace), options);
    }
    default:
      throw unknownCommand(`schedules ${action}`);
  }
}

/** Runs the `sofa rules` command with this action and arguments, and returns what to print. */
async function runRulesCommand(
  [action = 'list', ...args]: string[],
  options: CliOptions,
  terminal: Terminal,
): Promise<string> {
  const print = (value: object, text: string) =>
    options.json ? JSON.stringify(value, null, 2) : text;
  /** Returns the only argument, the ID of a rule. */
  const requireRuleId = () => {
    const [id, ...rest] = args;
    const required = requireName(id, 'rule');
    rejectArguments(rest);
    return required;
  };

  switch (action) {
    case 'list': {
      allowOptions(options, 'json', 'project');
      rejectArguments(args);
      const rules = await fetchEventRules(await loadApiUrl(), options.project);
      return print(rules, formatEventRules(rules));
    }
    case 'new': {
      allowOptions(options, 'event', 'file', 'json', 'label', 'prompt', 'source');
      const [projectName, ...rest] = args;
      const project = requireName(projectName, 'project');
      rejectArguments(rest);
      const {source, event: eventType, prompt, file} = options;
      if (source === undefined || eventType === undefined) {
        throw new CliError(
          'Say which events it matches, such as --source linear --event issue.created',
        );
      }
      const fields = {
        project,
        source: parseEventSource(source),
        eventType,
        label: onlyValue('label', options.label) ?? null,
      };
      const promptSource = readTextOptions('prompt', prompt, file);
      const rule = await createEventRuleWithPrompt(
        await loadApiUrl(),
        fields,
        promptSource,
        terminal,
      );
      return rule
        ? print(rule, `Created ${describeEventRule(rule)}`)
        : 'Aborted; no event rule created.';
    }
    case 'edit': {
      allowOptions(options, 'clear-label', 'event', 'file', 'json', 'label', 'prompt', 'source');
      const id = requireRuleId();
      const {source, event: eventType, prompt, file} = options;
      const label = onlyValue('label', options.label);
      if (label !== undefined && options['clear-label']) {
        throw new CliError('Choose --label or --clear-label. See sofa --help');
      }
      const changes = {
        source: source === undefined ? undefined : parseEventSource(source),
        eventType,
        label: options['clear-label'] ? null : label,
      };
      const promptSource = readTextOptions('prompt', prompt, file);
      const rule = await editEventRule(await loadApiUrl(), id, changes, promptSource, terminal);
      return rule ? print(rule, `Updated ${describeEventRule(rule)}`) : 'No changes made.';
    }
    case 'pause':
    case 'resume': {
      allowOptions(options, 'json');
      const id = requireRuleId();
      const rule = await changeEventRulePause(await loadApiUrl(), id, action);
      const verb = action === 'pause' ? 'Paused' : 'Resumed';
      return print(rule, `${verb} ${describeEventRule(rule)}`);
    }
    case 'rm': {
      allowOptions(options, 'json');
      const id = requireRuleId();
      const rule = await deleteEventRule(await loadApiUrl(), id);
      return print(rule, `Removed ${describeEventRule(rule)}`);
    }
    default:
      throw unknownCommand(`rules ${action}`);
  }
}

/** Runs the `sofa event` command with this source and type, and returns what to print. */
async function runEventCommand(
  [sourceName, eventType, ...rest]: string[],
  options: CliOptions,
  terminal: Terminal,
): Promise<string> {
  allowOptions(
    options,
    'author',
    'body',
    'file',
    'id',
    'json',
    'label',
    'link',
    'project',
    'title',
    'url',
  );
  if (!sourceName || !eventType) {
    throw new CliError('Give the source and type of the event, such as custom backup.failed');
  }
  const source = parseEventSource(sourceName);
  rejectArguments(rest);
  const {title, body, file, project, url, author, id: eventId} = options;
  if (title === undefined) {
    throw new CliError('Say what happened with --title <text>');
  }
  const bodySource = readTextOptions('body', body, file);
  const externalId = onlyValue('link', options.link);

  const apiUrl = await loadApiUrl();
  const result = await sendEvent(apiUrl, {
    source,
    eventType,
    eventId,
    project,
    externalId,
    labels: options.label ?? [],
    title,
    body: bodySource ? await readText(bodySource, terminal) : undefined,
    url,
    author,
  });
  return options.json ? JSON.stringify(result, null, 2) : describeEventResult(apiUrl, result);
}

/** Returns the value of an option that only some commands take several times. */
function onlyValue(option: 'label' | 'link', values: string[] = []): string | undefined {
  if (values.length > 1) {
    throw new CliError(`This command takes --${option} only once. See sofa --help`);
  }
  return values[0];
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
  resource: 'project' | 'rule' | 'schedule' | 'workspace',
): string {
  if (!name) {
    // Rules have no name
    const property = resource === 'rule' ? 'ID' : 'name';
    throw new CliError(`Give the ${property} of a ${resource}. See sofa --help`);
  }
  return name;
}

/**
 * Returns the name of a new workspace, from its argument or its option, or undefined if the user gave
 * none.
 *
 * @throws {CliError} If the user gave both, or the name is not valid.
 */
function readWorkspaceName(
  argument: string | undefined,
  option: string | undefined,
): string | undefined {
  if (argument !== undefined && option !== undefined) {
    throw new CliError(
      "Give the workspace's name as an argument or with --name, not both. See sofa --help",
    );
  }
  const name = argument ?? option;
  if (name === undefined) {
    return undefined;
  }
  const {error} = WorkspaceNameSchema.safeParse(name);
  if (error) {
    throw new CliError(`Invalid workspace name: ${error.issues[0]?.message}. See sofa --help`);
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
        'author': {type: 'string'},
        'body': {type: 'string'},
        'clear-label': {type: 'boolean'},
        'cron': {type: 'string'},
        'event': {type: 'string'},
        'file': {type: 'string', short: 'f'},
        'fresh': {type: 'boolean'},
        'help': {type: 'boolean', short: 'h'},
        'id': {type: 'string'},
        'json': {type: 'boolean'},
        'label': {type: 'string', multiple: true},
        'link': {type: 'string', multiple: true},
        'live': {type: 'boolean'},
        'name': {type: 'string'},
        'no-browser': {type: 'boolean'},
        'project': {type: 'string'},
        'prompt': {type: 'string'},
        'source': {type: 'string'},
        'ssh': {type: 'boolean'},
        'title': {type: 'string'},
        'tsv': {type: 'boolean'},
        'tz': {type: 'string'},
        'url': {type: 'string'},
        'version': {type: 'boolean', short: 'V'},
        'wait': {type: 'boolean'},
      },
    });
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    // parseArgs only throws errors about the arguments, such as an unknown option. Those of `sofa secrets`
    // are not repeated, as one can be the value of a secret
    const command = args.find(arg => !arg.startsWith('-'));
    const problem = command === 'secrets' ? 'Invalid options' : error.message;
    throw new CliError(`${problem}. See sofa --help`);
  }
}

/** Returns the status, with the time of the API's answer if it comes from the cache. */
function formatStatus(status: StatusResponse, fetchedAt?: string): string {
  return [
    `Version:               ${status.version}`,
    `Minimum CLI version:   ${status.minCliVersion}`,
    `Database:              ${status.database}`,
    ...(status.mac === undefined ? [] : [`Mac for phones:        ${status.mac.state}`]),
    ...(status.mac?.realAndroid === undefined
      ? []
      : [`Real Android phone:    ${status.mac.realAndroid}`]),
    ...(fetchedAt === undefined ? [] : [`Cached:                ${fetchedAt}`]),
  ].join('\n');
}
