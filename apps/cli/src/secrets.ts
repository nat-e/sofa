import {
  ProjectNameSchema,
  type ProjectSecretListResponse,
  SetProjectSecretRequestSchema,
  VariableNameSchema,
} from '@sofa/contract';
import type {z} from 'zod';
import {CliError} from './cli-error.ts';
import {formatTable} from './table.ts';
import type {Terminal} from './terminal.ts';

/** The arguments that say which secret a command is about. */
interface SecretRef {
  project: string;
  name: string;
}

/**
 * Returns the name of the project that is the only argument.
 *
 * @throws {CliError} If the arguments are not valid. Its message repeats none, as one can be the value of
 *     a secret.
 */
export function parseProjectArgument([project, ...rest]: string[]): string {
  rejectMoreArguments(rest);
  return requireValidName('project', ProjectNameSchema, project);
}

/**
 * Returns the names of the project and the secret that are the only arguments.
 *
 * @throws {CliError} Like `parseProjectArgument`.
 */
export function parseSecretArguments([project, name, ...rest]: string[]): SecretRef {
  rejectMoreArguments(rest);
  return {
    project: requireValidName('project', ProjectNameSchema, project),
    name: requireValidName('secret', VariableNameSchema, name),
  };
}

function rejectMoreArguments(rest: string[]): void {
  if (rest.length > 0) {
    throw new CliError('Too many arguments. The value of a secret is never one. See sofa --help');
  }
}

function requireValidName(resource: 'project' | 'secret', schema: z.ZodString, name = ''): string {
  const problem = schema.safeParse(name).error;
  if (problem) {
    const reason = problem.issues[0]?.message;
    throw new CliError(`Give the name of a ${resource}. ${reason}. See sofa --help`);
  }
  return name;
}

/**
 * Asks for the value of a secret without showing it, or reads it from the standard input if that is not
 * a terminal. Drops the line ends after it, which commands such as `echo` add.
 *
 * @throws {CliError} If the user leaves, or the value is not valid.
 */
export async function readSecretValue(name: string, terminal: Terminal): Promise<string> {
  const text = await terminal.readSecret(`Value of ${name} (one line, not shown): `);
  if (text === null) {
    throw new CliError('Cancelled; no secret set');
  }
  const {data, error} = SetProjectSecretRequestSchema.safeParse({
    value: text.replace(/[\r\n]+$/, ''),
  });
  if (error) {
    throw new CliError(`Invalid value: ${error.issues[0]?.message}`);
  }
  return data.value;
}

/** Returns a table of secrets, with the time of their last change in UTC. */
export function formatSecrets({secrets}: ProjectSecretListResponse): string {
  if (secrets.length === 0) {
    return 'No secrets.';
  }
  return formatTable([
    ['NAME', 'UPDATED'],
    ...secrets.map(({name, updatedAt}) => [name, updatedAt.slice(0, 16).replace('T', ' ')]),
  ]);
}
