import {validationDetails} from '@sofa/contract';
import type {z} from 'zod';
import type {PrivateToolResult} from './private-tools.ts';

/** The most characters of an answer. */
export const MAX_ANSWER_LENGTH = 16_000;

/** The answer of a tool to the agent. */
export interface Answer {
  text: string;
  /** The picture to add, in base64. */
  picture?: {data: string; mimeType: string};
  /** The IDs of what the call was about, for the log. */
  logFields?: {[field: string]: string};
}

/**
 * Returns what `answer` says to a call, or why the call is refused: its arguments are invalid, or
 * `answer` throws an error for which `refusalCode` returns a code, as the agent can act on it.
 */
export async function answerCall<Input extends z.ZodType>(
  input: Input,
  args: Record<string, unknown>,
  answer: (value: z.infer<Input>) => Promise<Answer>,
  refusalCode: (error: unknown) => string | null,
): Promise<PrivateToolResult> {
  const parsed = input.safeParse(args);
  if (!parsed.success) {
    const problems = validationDetails(parsed.error).map(({path, message}) =>
      path === '' ? message : `${path}: ${message}`,
    );
    return refuse('VALIDATION_ERROR', problems.join('\n'));
  }
  try {
    const {text, picture, logFields} = await answer(parsed.data);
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
}

/** Returns the answer to a call that is refused, for the reason with this code. */
export function refuse(code: string, reason: string): PrivateToolResult {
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
