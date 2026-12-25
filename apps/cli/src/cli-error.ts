import type {ValidationDetail} from '@sofa/contract';

/** An error the user can act on. The CLI prints its message, without a stack trace, and exits 1. */
export class CliError extends Error {
  override readonly name: string = 'CliError';
}

/** Returns a line for each invalid field, to add to an error's message. */
export function formatDetails(details: readonly ValidationDetail[]): string[] {
  return details.map(({path, message}) => (path ? `  ${path}: ${message}` : `  ${message}`));
}
