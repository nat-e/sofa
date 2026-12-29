import {type ToolDefinition, validationDetails} from '@sofa/contract';
import type {z} from 'zod';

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

/** The result of a call, as MCP defines it, with what the log can say about it. */
export interface ToolResult {
  content: Array<{type: 'text'; text: string} | {type: 'image'; data: string; mimeType: string}>;
  isError?: boolean;
  /** IDs and codes to log, which the caller does not get. Never what the agent wrote or gets. */
  logFields: {[field: string]: string};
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
  /** The IDs of what the call was about, for the log. */
  logFields?: {[field: string]: string};
}

/**
 * Returns a tool that says what `answer` returns, or why a call is refused: its arguments are invalid, or
 * `answer` throws an error for which `refusalCode` returns a code, as the agent can act on it.
 */
export function createTool<Input extends z.ZodType>(
  definition: ToolDefinition<Input>,
  answer: (value: z.infer<Input>, caller: ToolCaller) => Promise<Answer>,
  refusalCode: (error: unknown) => string | null,
): Tool {
  return {
    ...definition,
    async execute(args, caller) {
      const parsed = definition.input.safeParse(args);
      if (!parsed.success) {
        const problems = validationDetails(parsed.error).map(({path, message}) =>
          path === '' ? message : `${path}: ${message}`,
        );
        return refuse('VALIDATION_ERROR', problems.join('\n'));
      }
      try {
        const {text, picture, logFields} = await answer(parsed.data, caller);
        return {
          content: [
            {type: 'text', text: truncate(text, MAX_ANSWER_LENGTH)},
            ...(picture ? [{type: 'image' as const, ...picture}] : []),
          ],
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
  };
}

/** Returns the answer to a call that is refused, for the reason with this code. */
function refuse(code: string, reason: string): ToolResult {
  return {
    content: [{type: 'text', text: truncate(`${code}: ${reason}`, MAX_ANSWER_LENGTH)}],
    isError: true,
    logFields: {outcome: code},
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
