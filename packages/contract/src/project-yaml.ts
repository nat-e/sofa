import {LineCounter, parseDocument, stringify} from 'yaml';
import {type ValidationDetail, validationDetails} from './error.ts';
import {type ProjectConfig, ProjectConfigSchema} from './project.ts';

/** The project a YAML file describes, or everything wrong with the file. */
export type ParseProjectYamlResult =
  {ok: true; config: ProjectConfig} | {ok: false; errors: ValidationDetail[]};

/** Reads and validates a project's YAML. */
export function parseProjectYaml(source: string): ParseProjectYamlResult {
  const lineCounter = new LineCounter();
  const document = parseDocument(source, {
    lineCounter,
    logLevel: 'error',
    prettyErrors: false,
    uniqueKeys: true,
    version: '1.2',
  });
  // Such as an unknown tag, whose value would be read as plain text
  const problems = [...document.errors, ...document.warnings];
  if (problems.length > 0) {
    const errors = problems.map(({message, pos}) => {
      const {line, col} = lineCounter.linePos(pos[0]);
      return {path: '', message: `${message} (line ${line}, column ${col})`};
    });
    return {ok: false, errors};
  }

  let value: unknown;
  try {
    value = document.toJS();
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    // Aliases are only resolved here
    return {ok: false, errors: [{path: '', message: error.message}]};
  }

  const result = ProjectConfigSchema.safeParse(value);
  return result.success
    ? {ok: true, config: result.data}
    : {ok: false, errors: validationDetails(result.error)};
}

/**
 * Returns the YAML `parseProjectYaml` reads back as the same config. Leaves out empty fields, and
 * the fields that only a stored `Project` has.
 */
export function formatProjectYaml(config: ProjectConfig): string {
  // `stringify` leaves out undefined fields
  const fields = {
    name: config.name,
    size: config.size,
    setupCommand: config.setupCommand ?? undefined,
    devCommand: config.devCommand ?? undefined,
    instructions: config.instructions ?? undefined,
    secretName: config.secretName ?? undefined,
    readToolsUrl: config.readToolsUrl ?? undefined,
    writeToolsUrl: config.writeToolsUrl ?? undefined,
    maxWorkspaces: config.maxWorkspaces ?? undefined,
    paused: config.paused || undefined,
    repos: undefinedIfEmpty(
      config.repos.map(({name, url, defaultBranch, access}) => ({
        name,
        url,
        defaultBranch,
        access,
      })),
    ),
    services: undefinedIfEmpty(
      config.services.map(({name, image, variables, mounts}) => ({
        name,
        image,
        variables: Object.keys(variables).length > 0 ? variables : undefined,
        mounts: undefinedIfEmpty(mounts.map(({path, folder}) => ({path, folder}))),
      })),
    ),
    previews: undefinedIfEmpty(config.previews.map(({name, port}) => ({name, port}))),
  };
  const options = {aliasDuplicateObjects: false, lineWidth: 0};
  const yaml = stringify(fields, options);
  // Quote text instead of writing it as a block when the block would end the file with empty lines, or
  // would start with one: `yaml` misreads a block of only whitespace
  const hasUnsafeBlock = /\|[+-]?\d?\n\s*\n|\n\n$/.test(yaml);
  return hasUnsafeBlock ? stringify(fields, {...options, blockQuote: false}) : yaml;
}

function undefinedIfEmpty<T>(items: T[]): T[] | undefined {
  return items.length > 0 ? items : undefined;
}

/** Returns a commented YAML file to start a new project from, valid as it is. */
export function renderProjectTemplate(name = 'my-project'): string {
  return `# A Sofa project. Lines that start with # are ignored: remove the # to use an example.

# Lowercase letters, digits, - and _. It cannot change later
${stringify({name}).trimEnd()}

# small (1 GB) or large (8 GB), services included
size: small

# Run when a workspace starts: once to set it up, then to serve the previews
# setupCommand: ./scripts/sofa-setup.sh
# devCommand: process-compose up

# Added to what the agent knows about the project
# instructions: |
#   Answer in French.

# The Kubernetes secret with the project's variables
# secretName: sofa-project-example

# The Metorial tools the agent can use
# readToolsUrl: https://example.com/read
# writeToolsUrl: https://example.com/write

# How many workspaces can be open at once
# maxWorkspaces: 3

# Stops new workspaces from starting
# paused: true

# The first repo is the start folder. Its access is read, branches (pushes branches) or direct (also
# commits to the default branch)
# repos:
#   - name: example
#     url: https://github.com/nat-e/example.git
#     defaultBranch: main
#     access: branches

# Containers that run next to the workspace, on localhost. Their images must be pinned to a version.
# A mount's folder is in the workspace. Variables are not secret
# services:
#   - name: db
#     image: postgres:18.3-trixie
#     variables:
#       POSTGRES_HOST_AUTH_METHOD: trust
#     mounts:
#       - path: /var/lib/postgresql/18/docker
#         folder: services/db

# The ports of the workspace to open in a browser
# previews:
#   - name: web
#     port: 5173
`;
}
