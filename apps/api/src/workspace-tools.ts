import {
  formatWorkspaceState,
  type Schedule,
  type ToolDefinition,
  WORKSPACE_TOOLS,
  type Workspace,
  type WorkspaceMessage,
} from '@sofa/contract';
import type {z} from 'zod';
import type {Database} from './database.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {InvalidCronError, type ScheduleManager} from './schedule-manager.ts';
import {listSchedules} from './schedule-store.ts';
import {toSingleLine} from './single-line.ts';
import {
  type Answer,
  createTool,
  MAX_ANSWER_LENGTH,
  type Tool,
  type ToolCaller,
  truncate,
} from './tool-answers.ts';
import type {WorkspaceManager} from './workspace-manager.ts';
import {
  findProjectWorkspaceDetail,
  listProjectWorkspaces,
  type WorkspaceDetail,
} from './workspace-store.ts';

/** The most characters of a prompt or a message in an answer. */
const MAX_EXCERPT_LENGTH = 1_000;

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
 * Returns `WORKSPACE_TOOLS`. They only see and change the project of the workspace that calls them:
 * another project's workspace or schedule is like one that does not exist.
 *
 * Nothing calls them yet: INF-95 will serve them to Metorial over MCP.
 */
export function createWorkspaceTools({
  database,
  workspaces,
  schedules,
}: WorkspaceToolsOptions): Tool[] {
  function create<Input extends z.ZodType>(
    definition: ToolDefinition<Input>,
    answer: (value: z.infer<Input>, caller: ToolCaller) => Promise<Answer>,
  ): Tool {
    return createTool(definition, answer, refusalCode);
  }

  /** Returns the answer about a schedule that a call has just changed. */
  function answerWithSchedule(outcome: string, schedule: Schedule): Answer {
    return {
      text: `${outcome}\n\n${formatSchedule(schedule, schedules.nextRunAt(schedule))}`,
      logFields: {targetScheduleId: schedule.id},
    };
  }

  return [
    create(WORKSPACE_TOOLS.workspaceList, async (options, {projectId}) => {
      const {workspaces: listed, total} = await listProjectWorkspaces(database, projectId, options);
      const count = listed.length < total ? `${listed.length} of ${total}` : `${total}`;
      const header = `The workspaces of this project, newest first (${count})`;
      return {
        text: [header, ...listed.map(workspace => formatWorkspace(workspace))].join('\n\n'),
      };
    }),

    create(WORKSPACE_TOOLS.workspaceRead, async ({workspace: ref}, {projectId}) => {
      const detail = found(
        await findProjectWorkspaceDetail(database, projectId, ref),
        `Workspace ${ref}`,
      );
      return {
        text: formatDetail(detail),
        logFields: {targetWorkspaceId: detail.workspace.id},
      };
    }),

    create(WORKSPACE_TOOLS.workspaceStart, async (fields, {userId, projectName}) => {
      const workspace = found(
        await workspaces.create({...fields, project: projectName}, userId),
        `Project ${projectName}`,
      );
      return {
        text: `Created a workspace. It starts once there is a free slot.\n\n${formatWorkspace(workspace)}`,
        logFields: {targetWorkspaceId: workspace.id},
      };
    }),

    create(
      WORKSPACE_TOOLS.workspaceMessage,
      async ({workspace: ref, text}, {projectId, workspaceId: senderWorkspaceId}) => {
        const message = found(
          await workspaces.sendMessage(ref, text, {projectId, senderWorkspaceId}),
          `Workspace ${ref}`,
        );
        return {
          text: `Stored the message. The agent of ${ref} gets it as soon as its workspace runs.`,
          logFields: {targetWorkspaceId: message.workspaceId},
        };
      },
    ),

    create(WORKSPACE_TOOLS.workspaceWake, async ({workspace: ref}, {projectId}) => {
      const workspace = found(await workspaces.wake(ref, {projectId}), `Workspace ${ref}`);
      return {
        text: formatWorkspace(workspace),
        logFields: {targetWorkspaceId: workspace.id},
      };
    }),

    create(WORKSPACE_TOOLS.scheduleList, async (_input, {projectId}) => {
      const listed = await listSchedules(database, {projectId});
      const texts = listed.map(schedule => formatSchedule(schedule, schedules.nextRunAt(schedule)));
      return {text: [`The schedules of this project (${listed.length})`, ...texts].join('\n\n')};
    }),

    create(WORKSPACE_TOOLS.scheduleCreate, async (fields, {userId, projectName}) => {
      const schedule = found(
        await schedules.create({...fields, project: projectName}, userId),
        `Project ${projectName}`,
      );
      return answerWithSchedule('Created a schedule.', schedule);
    }),

    create(WORKSPACE_TOOLS.scheduleUpdate, async ({schedule: ref, ...changes}, {projectId}) => {
      const schedule = found(await schedules.update(ref, changes, {projectId}), `Schedule ${ref}`);
      return answerWithSchedule('Changed the schedule.', schedule);
    }),

    create(WORKSPACE_TOOLS.scheduleControl, async ({schedule: ref, action}, {projectId}) => {
      if (action === 'run') {
        const workspace = found(await schedules.runNow(ref, {projectId}), `Schedule ${ref}`);
        return {
          text: `Ran the schedule, in a new workspace.\n\n${formatWorkspace(workspace)}`,
          logFields: {targetWorkspaceId: workspace.id},
        };
      }
      const schedule = found(await schedules[action](ref, {projectId}), `Schedule ${ref}`);
      const outcome = action === 'pause' ? 'Paused the schedule.' : 'Resumed the schedule.';
      return answerWithSchedule(outcome, schedule);
    }),

    create(WORKSPACE_TOOLS.scheduleDelete, async ({schedule: ref}, {projectId}) => {
      const {id, name} = found(await schedules.remove(ref, {projectId}), `Schedule ${ref}`);
      return {text: `Deleted the schedule ${name}.`, logFields: {targetScheduleId: id}};
    }),
  ];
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

/** Returns a few lines about a workspace. */
function formatWorkspace(workspace: Workspace): string {
  const {id, name, state, agentState, waitingFor, failureReason, branches} = workspace;
  // The agent of a workspace that does not run has nothing to say
  const agent = state === 'running' ? `, its agent is ${agentState}` : '';
  return [
    `${name}: ${formatWorkspaceState(workspace)}${agent}`,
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
  const start = [
    formatWorkspace(workspace),
    `# Last answer of its agent\n\n${lastOutput ?? 'None yet'}`,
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
  const {id, name, cron, timeZone, lastRunAt, prompt} = schedule;
  return [
    `${name}: ${cron} (${timeZone})`,
    `ID: ${id}`,
    `Last run: ${lastRunAt ?? 'never'}`,
    `Next run: ${nextRunAt?.toISOString() ?? 'none, as it is paused'}`,
    `Prompt: ${excerpt(prompt)}`,
  ].join('\n');
}

function excerpt(text: string): string {
  return truncate(text, MAX_EXCERPT_LENGTH);
}
