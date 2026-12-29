import {
  ProjectNameSchema,
  type ProjectSecretListResponse,
  SetProjectSecretRequestSchema,
  VariableNameSchema,
} from '@sofa/contract';
import type {z} from 'zod';
import {deleteSecret, fetchSecrets, setSecret} from './api.ts';
import {CliError} from './cli-error.ts';
import {loadApiUrl} from './config.ts';
import {formatTable} from './table.ts';
import type {Terminal} from './terminal.ts';

/** The time at which a change of a secret applies. */
const CHANGE_HINT =
  'Workspaces get the change when they next start, such as with sofa sleep and sofa wake';

/**
 * Lists, sets or removes the secrets of a project, as the arguments of `sofa secrets` say. Returns what
 * to print.
 *
 * @throws {CliError} If the arguments are not valid, the user leaves, or the API is unreachable or
 *     refuses. Its message repeats no argument that is not valid, as it can be the value of a secret.
 */
export async function runSecrets(
  [action, ...args]: string[],
  format: 'text' | 'json',
  terminal: Terminal,
): Promise<string> {
  const print = (value: object, text: string) =>
    format === 'json' ? JSON.stringify(value, null, 2) : text;

  switch (action) {
    case 'ls': {
      const [project, ...rest] = args;
      rejectMoreArguments(rest);
      const name = requireValidName('project', ProjectNameSchema, project);
      const secrets = await fetchSecrets(await loadApiUrl(), name);
      return print(secrets, formatSecrets(secrets));
    }
    case 'set': {
      const {project, name} = parseSecretArguments(args);
      const apiUrl = await loadApiUrl();
      const secret = await setSecret(apiUrl, project, name, await readSecretValue(name, terminal));
      return print(secret, `Set secret ${name} of ${project}. ${CHANGE_HINT}`);
    }
    case 'rm': {
      const {project, name} = parseSecretArguments(args);
      const secret = await deleteSecret(await loadApiUrl(), project, name);
      return print(secret, `Removed secret ${name} of ${project}. ${CHANGE_HINT}`);
    }
    default:
      throw new CliError('Choose secrets ls, secrets set or secrets rm. See sofa --help');
  }
}

/** Returns the names of the project and the secret that are the only arguments. */
function parseSecretArguments([project, name, ...rest]: string[]) {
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
 */
async function readSecretValue(name: string, terminal: Terminal): Promise<string> {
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
function formatSecrets({secrets}: ProjectSecretListResponse): string {
  if (secrets.length === 0) {
    return 'No secrets.';
  }
  return formatTable([
    ['NAME', 'UPDATED'],
    ...secrets.map(({name, updatedAt}) => [name, updatedAt.slice(0, 16).replace('T', ' ')]),
  ]);
}
