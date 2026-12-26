import type {ValidationDetail} from '@sofa/contract';

/** An error the user can act on. The CLI prints its message, without a stack trace, and exits 1. */
export class CliError extends Error {
  override readonly name: string = 'CliError';
}

/**
 * An error thrown when a command only did a part of its work. The CLI prints `output`, which says what
 * failed, like the output of a command that succeeds, and exits 1.
 */
export class PartialFailureError extends CliError {
  override readonly name = 'PartialFailureError';
  readonly output: string;

  constructor(message: string, output: string) {
    super(message);
    this.output = output;
  }
}

/** Returns a line for each invalid field, to add to an error's message. */
export function formatDetails(details: readonly ValidationDetail[]): string[] {
  return details.map(({path, message}) => (path ? `  ${path}: ${message}` : `  ${message}`));
}
