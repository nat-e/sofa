import {
  isAutonomousKind,
  type Schedule,
  type ToolDefinition,
  validationDetails,
  WORKSPACE_TOOLS,
  WORKSPACE_TOOLS_PROVIDER,
  type Workspace,
  type WorkspaceMessage,
} from '@sofa/contract';
import type {z} from 'zod';
import type {Database} from './database.ts';
import type {PrivateToolContext, PrivateToolRegistry, PrivateToolResult} from './private-tools.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {InvalidCronError, type ScheduleManager} from './schedule-manager.ts';
import {listSchedules} from './schedule-store.ts';
import {toSingleLine} from './single-line.ts';
import type {WorkspaceManager} from './workspace-manager.ts';
import {
  findProjectWorkspaceDetail,
  listProjectWorkspaces,
  type WorkspaceDetail,
} from './workspace-store.ts';

/**
 * The open tasks of a project at which no tool starts another, so that an agent which loops, or does
 * what a stranger wrote, cannot fill the servers.
 */
const MAX_OPEN_TASKS = 10;

/** The most characters of an answer. */
const MAX_ANSWER_LENGTH = 16_000;
/** The most characters of a prompt or a message in an answer. */
const MAX_EXCERPT_LENGTH = 1_000;

/** What a tool tells the agent. */
interface Answer {
  text: string;
  /** The IDs of what the call was about, for the log. */
  logFields?: {[field: string]: string};
}

/** An error thrown when the project of the caller does not have what a call is about. */
class NotFoundError extends Error {
  override readonly name = 'NotFoundError';
}

interface WorkspaceToolsOptions {
  database: Database;
  workspaces: WorkspaceManager;
  schedules: ScheduleManager;
}

/**
 * Makes a registry answer all of `WORKSPACE_TOOLS`. They only see and change the project of the
 * workspace that calls them: another project's workspace or schedule is like one that does not exist.
 */
export function registerWorkspaceTools(
  registry: PrivateToolRegistry,
  {database, workspaces, schedules}: WorkspaceToolsOptions,
): void {
  /** Adds a tool, whose errors that the agent can act on become its answer. */
  function register<Input extends z.ZodType>(
    {name, input}: ToolDefinition<Input>,
    answer: (value: z.infer<Input>, caller: PrivateToolContext) => Promise<Answer>,
  ): void {
    registry.register({
      name,
      providerSlug: WORKSPACE_TOOLS_PROVIDER,
      async execute(args, caller) {
        const parsed = input.safeParse(args);
        if (!parsed.success) {
          const problems = validationDetails(parsed.error).map(({path, message}) =>
            path === '' ? message : `${path}: ${message}`,
          );
          return refuse('VALIDATION_ERROR', problems.join('\n'));
        }
        try {
          const {text, logFields} = await answer(parsed.data, caller);
          return {
            content: [{type: 'text', text: truncate(text, MAX_ANSWER_LENGTH)}],
            logFields: {...logFields, outcome: 'OK'},
          };
        } catch (error) {
          const code = refusalCode(error);
          if (code === null || !(error instanceof Error)) {
            throw error;
          }
          return refuse(code, error.message);
        }
      },
    });
  }

  /** Returns the schedule of a project with this ID or name. */
  async function findSchedule(projectId: string, ref: string): Promise<Schedule> {
    const all = await listSchedules(database, {projectId});
    // A name can look like the ID of another schedule
    return found(
      all.find(({id}) => id === ref) ?? all.find(({name}) => name === ref),
      `Schedule ${ref}`,
    );
  }

  /** Returns the answer about a schedule that a call has just changed. */
  function answerWithSchedule(outcome: string, schedule: Schedule): Answer {
    return {
      text: `${outcome}\n\n${formatSchedule(schedule, schedules.nextRunAt(schedule))}`,
      logFields: {targetScheduleId: schedule.id},
    };
  }

  register(WORKSPACE_TOOLS.workspaceList, async (options, {projectId}) => {
    const {workspaces: listed, total} = await listProjectWorkspaces(database, projectId, options);
    const count = listed.length < total ? `${listed.length} of ${total}` : `${total}`;
    const header = `The workspaces of this project, newest first (${count})`;
    return {text: [header, ...listed.map(workspace => formatWorkspace(workspace))].join('\n\n')};
  });

  register(WORKSPACE_TOOLS.workspaceRead, async ({workspace: ref}, {projectId}) => {
    const detail = found(
      await findProjectWorkspaceDetail(database, projectId, ref),
      `Workspace ${ref}`,
    );
    return {
      text: formatDetail(detail),
      logFields: {targetWorkspaceId: detail.workspace.id},
    };
  });

  register(WORKSPACE_TOOLS.workspaceStart, async ({prompt, name}, {projectName}) => {
    const request = {project: projectName, name, prompt};
    const workspace = found(
      await workspaces.create(request, {maxOpenTasks: MAX_OPEN_TASKS}),
      `Project ${projectName}`,
    );
    return {
      text: `Created a task. It starts once there is a free slot.\n\n${formatWorkspace(workspace)}`,
      logFields: {targetWorkspaceId: workspace.id},
    };
  });

  register(
    WORKSPACE_TOOLS.workspaceMessage,
    async ({workspace: ref, text}, {projectId, workspaceId: senderWorkspaceId}) => {
      const message = found(
        await workspaces.sendMessage(ref, text, {source: 'user', projectId, senderWorkspaceId}),
        `Workspace ${ref}`,
      );
      return {
        text: `Stored the message. The agent of ${ref} gets it as soon as its workspace runs.`,
        logFields: {targetWorkspaceId: message.workspaceId},
      };
    },
  );

  register(WORKSPACE_TOOLS.workspaceWake, async ({workspace: ref}, {projectId}) => {
    const workspace = found(await workspaces.wake(ref, {projectId}), `Workspace ${ref}`);
    return {
      text: formatWorkspace(workspace),
      logFields: {targetWorkspaceId: workspace.id},
    };
  });

  register(WORKSPACE_TOOLS.scheduleList, async (_input, {projectId}) => {
    const listed = await listSchedules(database, {projectId});
    const texts = listed.map(schedule => formatSchedule(schedule, schedules.nextRunAt(schedule)));
    return {text: [`The schedules of this project (${listed.length})`, ...texts].join('\n\n')};
  });

  register(WORKSPACE_TOOLS.scheduleCreate, async (fields, {projectId, projectName}) => {
    const request = {...fields, project: projectName};
    const schedule = found(await schedules.create(request, {projectId}), `Project ${projectName}`);
    return answerWithSchedule('Created a schedule.', schedule);
  });

  register(WORKSPACE_TOOLS.scheduleUpdate, async ({schedule: ref, ...changes}, {projectId}) => {
    const {id} = await findSchedule(projectId, ref);
    const schedule = found(await schedules.update(id, changes, {projectId}), `Schedule ${ref}`);
    return answerWithSchedule('Changed the schedule.', schedule);
  });

  register(WORKSPACE_TOOLS.scheduleControl, async ({schedule: ref, action}, {projectId}) => {
    const {id} = await findSchedule(projectId, ref);
    if (action === 'run') {
      const job = found(await schedules.runNow(id, {projectId}), `Schedule ${ref}`);
      return {
        text: `Started a job of the schedule.\n\n${formatWorkspace(job)}`,
        logFields: {targetScheduleId: id, targetWorkspaceId: job.id},
      };
    }
    const schedule = found(await schedules[action](id, {projectId}), `Schedule ${ref}`);
    const outcome = action === 'pause' ? 'Paused the schedule.' : 'Resumed the schedule.';
    return answerWithSchedule(outcome, schedule);
  });

  register(WORKSPACE_TOOLS.scheduleDelete, async ({schedule: ref}, {projectId}) => {
    const {id} = await findSchedule(projectId, ref);
    const {name} = found(await schedules.remove(id, {projectId}), `Schedule ${ref}`);
    return {text: `Deleted the schedule ${name}.`, logFields: {targetScheduleId: id}};
  });
}

/** Returns a value that exists, or throws a `NotFoundError` about `subject`, such as `Workspace a`. */
function found<T>(value: T | null | undefined, subject: string): T {
  if (value === null || value === undefined) {
    throw new NotFoundError(`${subject} not found in this project`);
  }
  return value;
}

/** Returns the code of an error that refuses a call, or null for a failure of the API. */
function refusalCode(error: unknown): string | null {
  if (error instanceof WorkspaceRefusalError) {
    return error.code;
  }
  if (error instanceof NotFoundError) {
    return 'NOT_FOUND';
  }
  return error instanceof InvalidCronError ? 'VALIDATION_ERROR' : null;
}

function refuse(code: string, reason: string): PrivateToolResult {
  return {
    content: [{type: 'text', text: truncate(`${code}: ${reason}`, MAX_ANSWER_LENGTH)}],
    isError: true,
    logFields: {outcome: code},
  };
}

/** Returns a few lines about a workspace. */
function formatWorkspace(workspace: Workspace): string {
  const {id, name, kind, state, agentState, waitingFor, failureReason, branches} = workspace;
  // The agent of a workspace that does not run has nothing to say
  const agent = state === 'running' ? `, its agent is ${agentState}` : '';
  return [
    `${name}: ${kind}, ${state}${agent}`,
    `ID: ${id}`,
    ...(waitingFor === null ? [] : [`Waits for an answer to: ${toSingleLine(waitingFor)}`]),
    ...(failureReason === null ? [] : [`Failed: ${toSingleLine(failureReason)}`]),
    ...branches.map(({repo, branch}) => `Branch: ${branch} (${repo})`),
    `Last active: ${workspace.lastActiveAt}`,
  ].join('\n');
}

/**
 * Returns all about a workspace. Leaves out its oldest messages if they do not fit in an answer, as the
 * latest ones matter more.
 */
function formatDetail({workspace, lastOutput, messages, messageCount}: WorkspaceDetail): string {
  const {kind, prompt} = workspace;
  const noOutput = isAutonomousKind(kind) ? `None, as this is a ${kind}` : 'None yet';
  const start = [
    formatWorkspace(workspace),
    `# Opening prompt\n\n${prompt === null ? 'None' : excerpt(prompt)}`,
    `# Last answer of its agent\n\n${lastOutput ?? noOutput}`,
  ].join('\n\n');

  const texts: string[] = [];
  // Room for the header of the messages
  let length = start.length + 100;
  for (const message of messages.toReversed()) {
    const text = formatMessage(message);
    length += text.length + 2;
    if (length > MAX_ANSWER_LENGTH) {
      break;
    }
    texts.unshift(text);
  }
  const count = texts.length < messageCount ? `latest ${texts.length} of ${messageCount}` : 'all';
  const header = `# Messages sent to it (${messageCount === 0 ? 'none' : `${count}, oldest first`})`;
  return [start, header, ...texts].join('\n\n');
}

function formatMessage({text, createdAt, deliveredAt}: WorkspaceMessage): string {
  const status = deliveredAt === null ? 'not delivered yet' : 'delivered';
  return `[${createdAt}, ${status}]\n${excerpt(text)}`;
}

/** Returns a few lines about a schedule, whose next run is null while it is paused. */
function formatSchedule(schedule: Schedule, nextRunAt: Date | null): string {
  const {id, name, cron, timeZone, failuresInARow, lastRunAt, prompt} = schedule;
  return [
    `${name}: ${cron} (${timeZone})`,
    `ID: ${id}`,
    ...(failuresInARow === 0 ? [] : [`Failures in a row: ${failuresInARow}`]),
    `Last run: ${lastRunAt ?? 'never'}`,
    `Next run: ${nextRunAt?.toISOString() ?? 'none, as it is paused'}`,
    `Prompt: ${excerpt(prompt)}`,
  ].join('\n');
}

function excerpt(text: string): string {
  return truncate(text, MAX_EXCERPT_LENGTH);
}

/** Returns a text with at most `maxLength` characters, which says so if it was cut. */
function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  const mark = `… [cut, ${text.length} characters in all]`;
  const start = text
    .slice(0, maxLength - mark.length)
    // The first half of a character that was cut in two
    .replace(/[\uD800-\uDBFF]$/, '');
  return `${start}${mark}`;
}
