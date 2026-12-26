interface LogFields {
  [name: string]: unknown;
}

function write(level: 'info' | 'warn' | 'error', message: string, fields: LogFields): void {
  const entry = {time: new Date().toISOString(), level, message, ...fields};
  process.stdout.write(`${JSON.stringify(entry, serializeError)}\n`);
}

/** Replaces an `Error`, which JSON writes as `{}`, with its useful fields. */
function serializeError(_key: string, value: unknown): unknown {
  if (!(value instanceof Error)) {
    return value;
  }
  const {name, message, stack, cause} = value;
  return {name, message, code: 'code' in value ? value.code : undefined, stack, cause};
}

/** The structured log: one JSON object per line on stdout. */
export const log = {
  info(message: string, fields: LogFields = {}): void {
    write('info', message, fields);
  },
  warn(message: string, fields: LogFields = {}): void {
    write('warn', message, fields);
  },
  error(message: string, fields: LogFields = {}): void {
    write('error', message, fields);
  },
};

/** The parts of an error that are safe to log when its message, stack or cause can have a secret. */
interface ErrorDescription {
  errorName: string;
  errorCode?: string;
}

/** Returns the name and code of an error, which cannot have the URL or the token of a request. */
export function describeError(error: unknown): ErrorDescription {
  if (!(error instanceof Error)) {
    return {errorName: 'unknown'};
  }
  // fetch puts the error of the network in the cause
  const code = [error, error.cause]
    .map(source => (source instanceof Error && 'code' in source ? source.code : undefined))
    .find(value => typeof value === 'string');
  return {errorName: error.name, errorCode: code};
}
