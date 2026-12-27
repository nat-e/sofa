import {ApiError} from './api.ts';

interface LogFields {
  [name: string]: string | number | boolean | undefined;
}

/**
 * Writes a line to the log of `sofa-mac`. Never pass it a command, its output or the text of an error,
 * which `describeError` leaves out.
 */
export function log(message: string, fields: LogFields = {}): void {
  console.info(JSON.stringify({time: new Date().toISOString(), message, ...fields}));
}

/** Returns the parts of an error that cannot have the command, the output or the files of a build. */
export function describeError(error: unknown): LogFields {
  if (!(error instanceof Error)) {
    return {errorName: 'unknown'};
  }
  // fetch puts the error of the network in the cause
  const errorCode = [error, error.cause]
    .map(source => (source instanceof Error && 'code' in source ? source.code : undefined))
    .find(code => typeof code === 'string' || typeof code === 'number');
  const status = error instanceof ApiError ? error.status : undefined;
  return {errorName: error.name, errorCode, status};
}
