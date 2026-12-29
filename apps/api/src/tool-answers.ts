import {type ToolDefinition, validationDetails} from '@sofa/contract';
import type {z} from 'zod';
import {log} from './log.ts';

/** The most characters of an answer. */
export const MAX_ANSWER_LENGTH = 16_000;

/** The workspace that calls a tool. */
export interface ToolCaller {
  workspaceId: string;
  workspaceName: string;
  /** The ID of the workspace's user. */
  userId: string;
  projectId: string;
  projectName: string;
  /** The signal that aborts once nobody waits for the answer. */
  signal: AbortSignal;
}

/** The result of a call, as MCP defines it. */
export interface ToolResult {
  content: Array<{type: 'text'; text: string} | {type: 'image'; data: string; mimeType: string}>;
  isError?: boolean;
}

/** A tool that agents can call. */
export interface Tool extends ToolDefinition {
  /** Answers a call, whose arguments are as the agent wrote them. Only rejects if the API fails. */
  execute: (args: unknown, caller: ToolCaller) => Promise<ToolResult>;
}

/** The answer of a tool to the agent. */
export interface Answer {
  text: string;
  /** The picture to add, in base64. */
  picture?: {data: string; mimeType: string};
  /** The IDs of what the call was about, for the log. Never what the agent wrote or gets. */
  logFields?: {[field: string]: string};
}

/**
 * Returns a tool that says what `answer` returns, or why a call is refused: its arguments are invalid, or
 * `answer` throws an error for which `refusalCode` returns a code, as the agent can act on it. It logs
 * each call, without its arguments and its result.
 */
export function createTool<Input extends z.ZodType>(
  definition: ToolDefinition<Input>,
  answer: (value: z.infer<Input>, caller: ToolCaller) => Promise<Answer>,
  refusalCode: (error: unknown) => string | null,
): Tool {
  return {
    ...definition,
    async execute(args, caller) {
      const startedAt = performance.now();

      function logCall(outcome: string, logFields: Answer['logFields'] = {}): void {
        log.info('Tool call', {
          ...logFields,
          tool: definition.name,
          workspaceId: caller.workspaceId,
          projectId: caller.projectId,
          outcome,
          durationMs: Math.round(performance.now() - startedAt),
        });
      }

      function refuse(code: string, reason: string): ToolResult {
        logCall(code);
        return {
          content: [{type: 'text', text: truncate(`${code}: ${reason}`, MAX_ANSWER_LENGTH)}],
          isError: true,
        };
      }

      const parsed = definition.input.safeParse(args);
      if (!parsed.success) {
        const problems = validationDetails(parsed.error).map(({path, message}) =>
          path === '' ? message : `${path}: ${message}`,
        );
        return refuse('VALIDATION_ERROR', problems.join('\n'));
      }

      let result: Answer;
      try {
        result = await answer(parsed.data, caller);
      } catch (error) {
        const code = refusalCode(error);
        if (code === null || !(error instanceof Error)) {
          logCall('INTERNAL_ERROR');
          throw error;
        }
        return refuse(code, error.message);
      }

      const {text, picture, logFields} = result;
      logCall('OK', logFields);
      return {
        content: [
          {type: 'text', text: truncate(text, MAX_ANSWER_LENGTH)},
          ...(picture ? [{type: 'image' as const, ...picture}] : []),
        ],
      };
    },
  };
}

/** Returns a text with at most `maxLength` characters, which says so if it was cut. */
export function truncate(text: string, maxLength: number): string {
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
