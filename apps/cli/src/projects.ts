import {readFile} from 'node:fs/promises';
import {
  formatProjectYaml,
  type ParseProjectResult,
  type ProjectConfig,
  type ProjectListResponse,
  ProjectNameSchema,
  parseProjectYaml,
  renderProjectTemplate,
} from '@sofa/contract';
import {createProject, fetchProject, replaceProject} from './api.ts';
import {CliError, formatDetails} from './cli-error.ts';
import {editYaml} from './editor.ts';
import type {Terminal} from './terminal.ts';

/** Returns a table of projects. */
export function formatProjects({projects}: ProjectListResponse): string {
  if (projects.length === 0) {
    return 'No projects yet.';
  }

  const rows = [
    ['NAME', 'SIZE', 'REPOS', 'SERVICES', 'PREVIEWS', 'PAUSED'],
    ...projects.map(({name, size, repoCount, serviceCount, previewCount, paused}) => [
      name,
      size,
      `${repoCount}`,
      `${serviceCount}`,
      `${previewCount}`,
      paused ? 'yes' : 'no',
    ]),
  ];
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map(cells => cells[column]?.length ?? 0)),
  );
  return rows
    .map(cells =>
      cells
        .map((cell, column) => cell.padEnd(widths?.[column] ?? 0))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

interface NewProjectOptions {
  name?: string;
  /** The YAML file to read instead of opening an editor, or `-` for the standard input. */
  file?: string;
}

interface EditProjectOptions extends NewProjectOptions {
  name: string;
}

/**
 * Creates a project from a file, or from what the user writes in an editor. Returns what to print.
 *
 * @throws {CliError} If the project is invalid or cannot be created.
 */
export async function newProject(
  apiUrl: string,
  {name, file}: NewProjectOptions,
  terminal: Terminal,
): Promise<string> {
  const create = async (config: ProjectConfig) => {
    const project = await createProject(apiUrl, config);
    return `Created project ${project.name}`;
  };
  if (file !== undefined) {
    return create(await readConfigFile(file, name, terminal));
  }

  requireInteractive(terminal);
  const problem = name === undefined ? undefined : ProjectNameSchema.safeParse(name).error;
  if (problem) {
    throw new CliError(`Invalid project name: ${problem.issues[0]?.message}`);
  }
  const created = await editYaml(
    renderProjectTemplate(name),
    // Emptying the file is a way to give up, as for a Git commit
    async yaml => (yaml.trim() ? create(validConfig(parseProjectYaml(yaml))) : null),
    terminal,
  );
  return created ?? 'Aborted; no project created.';
}

/**
 * Changes a project to what a file has, or to what the user writes in an editor. Returns what to
 * print.
 *
 * @throws {CliError} If the project is missing or invalid, or cannot be changed.
 */
export async function editProject(
  apiUrl: string,
  {name, file}: EditProjectOptions,
  terminal: Terminal,
): Promise<string> {
  const replace = async (config: ProjectConfig) => {
    await replaceProject(apiUrl, name, config);
    return `Updated project ${name}`;
  };
  if (file !== undefined) {
    return replace(await readConfigFile(file, name, terminal));
  }

  requireInteractive(terminal);
  const updated = await editYaml(
    formatProjectYaml(await fetchProject(apiUrl, name)),
    async yaml => replace(validConfig(parseProjectYaml(yaml))),
    terminal,
  );
  return updated ?? 'No changes made.';
}

/** Reads the project in a YAML file, which must be called `name` or have no name if it is set. */
async function readConfigFile(
  file: string,
  name: string | undefined,
  terminal: Terminal,
): Promise<ProjectConfig> {
  let yaml: string;
  try {
    yaml = file === '-' ? await terminal.readInput() : await readFile(file, 'utf8');
  } catch (error) {
    throw new CliError(`Cannot read ${file}`, {cause: error});
  }

  const config = validConfig(parseProjectYaml(yaml, name));
  if (name !== undefined && config.name !== name) {
    throw new CliError(`The file describes the project ${config.name}, not ${name}`);
  }
  return config;
}

function validConfig(result: ParseProjectResult): ProjectConfig {
  if (!result.ok) {
    throw new CliError(['Invalid project:', ...formatDetails(result.errors)].join('\n'));
  }
  return result.config;
}

function requireInteractive(terminal: Terminal): void {
  if (!terminal.isInteractive) {
    throw new CliError('Editing needs a terminal. Pass the project as YAML with --file <path>');
  }
}
