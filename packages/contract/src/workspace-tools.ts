import {z} from 'zod';
import {TextSchema} from './project.ts';
import {
  CreateScheduleRequestSchema,
  ScheduleIdSchema,
  ScheduleNameSchema,
  UpdateScheduleRequestSchema,
} from './schedule.ts';
import {WorkspaceNameSchema, WorkspaceRefSchema} from './workspace.ts';

/** A tool as Metorial lists it to agents. The API checks the input of each call again. */
export interface ToolDefinition<Input extends z.ZodType = z.ZodType> {
  name: string;
  /** The text from which agents decide when and how to call it. */
  description: string;
  input: Input;
}

/** The slug of the custom provider in Metorial that has `WORKSPACE_TOOLS`. */
export const WORKSPACE_TOOLS_PROVIDER = 'sofa-workspaces';

const LongTextSchema = TextSchema.trim().min(1).max(32_768);
const WorkspaceInputSchema = z.strictObject({
  workspace: WorkspaceRefSchema.describe('The name or ID of a workspace of this project'),
});
const ScheduleRefSchema = z
  .union([ScheduleNameSchema, ScheduleIdSchema])
  .describe('The name or ID of a schedule of this project');
const ScheduleInputSchema = z.strictObject({schedule: ScheduleRefSchema});

/**
 * The tools that follow and start work in the project of the workspace that calls them. None takes a
 * project, as it is always the caller's.
 */
export const WORKSPACE_TOOLS = {
  workspaceList: {
    name: 'workspace_list',
    description:
      "List this project's workspaces, newest first: their name, state, branches, what their agent " +
      'is doing or waits for, and why they failed.',
    input: z.strictObject({
      includeArchived: z.boolean().default(false).describe('Whether to list removed ones too'),
      limit: z.int().min(1).max(100).default(50),
    }),
  },
  workspaceRead: {
    name: 'workspace_read',
    description:
      'Read one workspace of this project: its state, the last answer of its agent, and the latest ' +
      'messages sent to it, with its prompt unless there were more than 20. Works while it sleeps.',
    input: WorkspaceInputSchema,
  },
  workspaceStart: {
    name: 'workspace_start',
    description:
      'Start a new workspace in this project, with its own branches and agent. The agent does not ' +
      'see this conversation. It starts once there is a free slot.',
    input: z.strictObject({
      prompt: LongTextSchema.describe('The first message to the agent, with all that it needs'),
      name: WorkspaceNameSchema.optional().describe('Made from the prompt when missing'),
    }),
  },
  workspaceMessage: {
    name: 'workspace_message',
    description:
      'Send a message to the agent of another workspace of this project, and wake the workspace if ' +
      'it sleeps. Does not return the answer: read the workspace later.',
    input: z.strictObject({...WorkspaceInputSchema.shape, text: LongTextSchema}),
  },
  workspaceWake: {
    name: 'workspace_wake',
    description: 'Wake a workspace of this project that sleeps, without a message to its agent.',
    input: WorkspaceInputSchema,
  },
  scheduleList: {
    name: 'schedule_list',
    description:
      "List this project's schedules, which run a prompt regularly, with their last and next run.",
    input: z.strictObject({}),
  },
  scheduleCreate: {
    name: 'schedule_create',
    description:
      'Create a schedule in this project. Each run starts a new workspace with its own agent, which ' +
      'does not see this conversation or earlier runs.',
    input: CreateScheduleRequestSchema.omit({project: true}),
  },
  scheduleUpdate: {
    name: 'schedule_update',
    description: 'Change a schedule of this project. What is left out stays as it is.',
    input: z
      .strictObject({...ScheduleInputSchema.shape, ...UpdateScheduleRequestSchema.shape})
      .refine(
        ({schedule: _schedule, ...changes}) =>
          Object.values(changes).some(value => value !== undefined),
        'Must change at least one field',
      ),
  },
  scheduleControl: {
    name: 'schedule_control',
    description:
      'Pause a schedule of this project, resume it, or run it once now, even while it is paused.',
    input: z.strictObject({
      ...ScheduleInputSchema.shape,
      action: z.enum(['pause', 'resume', 'run']),
    }),
  },
  scheduleDelete: {
    name: 'schedule_delete',
    description: 'Delete a schedule of this project. The workspaces that it started stay.',
    input: ScheduleInputSchema,
  },
} as const satisfies Record<string, ToolDefinition>;
