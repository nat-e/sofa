import {stringify} from 'yaml';
import {type ParseProjectResult, type ProjectConfig, parseProjectConfig} from './project.ts';
import {formatYaml, readYaml} from './yaml.ts';

/** Reads and validates a project's YAML. `defaultName` names the project when the file does not. */
export function parseProjectYaml(source: string, defaultName?: string): ParseProjectResult {
  const yaml = readYaml(source);
  if (!yaml.ok) {
    return yaml;
  }
  let {value} = yaml;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    value = {name: defaultName, ...value};
  }
  return parseProjectConfig(value);
}

/**
 * Returns the YAML `parseProjectYaml` reads back as the same config. Leaves out empty fields, and
 * the fields that only a stored `Project` has.
 */
export function formatProjectYaml(config: ProjectConfig): string {
  const {requests, limits, storage} = config.resources;
  return formatYaml({
    name: config.name,
    resources: {
      requests: {cpu: requests.cpu, memory: requests.memory},
      limits: {cpu: limits.cpu ?? undefined, memory: limits.memory},
      storage,
    },
    setupCommand: config.setupCommand ?? undefined,
    devCommand: config.devCommand ?? undefined,
    instructions: config.instructions ?? undefined,
    secretName: config.secretName ?? undefined,
    readToolsUrl: config.readToolsUrl ?? undefined,
    writeToolsUrl: config.writeToolsUrl ?? undefined,
    deskToolsUrl: config.deskToolsUrl ?? undefined,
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
        mounts: undefinedIfEmpty(
          mounts.map(({path, folder}) => ({path, folder: folder ?? undefined})),
        ),
      })),
    ),
    previews: undefinedIfEmpty(config.previews.map(({name, port}) => ({name, port}))),
  });
}

function undefinedIfEmpty<T>(items: T[]): T[] | undefined {
  return items.length > 0 ? items : undefined;
}

/** Returns a commented YAML file to start a new project from, valid as it is. */
export function renderProjectTemplate(name = 'my-project'): string {
  return `# A Sofa project. Lines that start with # are ignored: remove the # to use an example.

# Lowercase letters, digits, - and _. It cannot change later
${stringify({name}).trimEnd()}

# What each workspace gets, services included, in the notation of Kubernetes. A workspace only starts
# if a server has room for its requests
resources:
  requests:
    # The CPU reserved for it: 1000m is a whole core
    cpu: 100m
    # The memory reserved for it, with Mi, Gi or Ti
    memory: 128Mi
  limits:
    # The most CPU it can use, above which it is slowed down. Without this, it has no limit
    # cpu: 4
    # The most memory it can use, above which it is stopped
    memory: 1Gi
  # Its disk. A change only applies to new workspaces
  storage: 5Gi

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
# Only for its desk, instead of the write tools
# deskToolsUrl: https://example.com/desk

# How many workspaces can be open at once
# maxWorkspaces: 3

# Stops new workspaces from starting
# paused: true

# The first repo is the start folder. Its access is read, or branches to push. Protect the default
# branch with the rules of the repo on GitHub
# repos:
#   - name: example
#     url: https://github.com/nat-e/example.git
#     defaultBranch: main
#     access: branches

# Containers that run next to the workspace, on localhost. Their images must be pinned to a version.
# A mount's folder is in the workspace. Without one, the path is an empty folder that restarts clear.
# Variables are not secret
# services:
#   - name: db
#     image: postgres:18.3-trixie
#     variables:
#       POSTGRES_HOST_AUTH_METHOD: trust
#     mounts:
#       - path: /var/lib/postgresql/18/docker
#         folder: services/db
#       - path: /var/run/postgresql

# The ports of the workspace to open in a browser
# previews:
#   - name: web
#     port: 5173
`;
}
