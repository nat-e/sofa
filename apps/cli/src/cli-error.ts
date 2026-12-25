/** An error the user can act on. The CLI prints its message, without a stack trace, and exits 1. */
export class CliError extends Error {
  override readonly name = 'CliError';
}
