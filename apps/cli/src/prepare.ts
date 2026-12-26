import {setTimeout as sleep} from 'node:timers/promises';
import type {Project} from '@sofa/contract';
import {ApiError, fetchProject, prepareProject} from './api.ts';
import {CliError, PartialFailureError} from './cli-error.ts';
import {stripControls} from './workspaces.ts';

const POLL_MS = 3_000;
/** The requests in a row that can fail while waiting, such as during a restart of the API. */
const MAX_FAILED_POLLS = 20;

interface PrepareOptions {
  /** Whether to start from nothing, instead of from the previous copy. */
  fresh: boolean;
  /** Whether to wait until the copy is ready. */
  wait: boolean;
  format: 'text' | 'json';
}

/**
 * Prepares the copy of the project called `name` that new workspaces start from. Returns what to
 * print.
 *
 * @throws {PartialFailureError} If the prepare fails while waiting for it, with what to print.
 * @throws {CliError} If the API is unreachable or refuses, or nothing is left to wait for.
 */
export async function runPrepare(
  apiUrl: string,
  name: string,
  {fresh, wait, format}: PrepareOptions,
): Promise<string> {
  const requested = await prepareProject(apiUrl, name, {fresh});
  if (!wait) {
    if (format === 'json') {
      return JSON.stringify(requested, null, 2);
    }
    return requested.prepareState === 'running'
      ? `Prepare is already running for ${name}`
      : `Queued prepare for ${name}`;
  }

  const project = await waitForPrepare(apiUrl, requested);
  const json = JSON.stringify(project, null, 2);
  if (project.prepareError !== null) {
    const message = `Prepare failed for ${name}: ${stripControls(project.prepareError)}`;
    throw new PartialFailureError(message, format === 'json' ? json : '');
  }
  if (project.preparedAt === null || project.preparedAt === requested.preparedAt) {
    throw new CliError(`Prepare of ${name} was stopped, as the project changed. Run it again`);
  }
  return format === 'json' ? json : `Prepared ${name} (${project.preparedAt})`;
}

/** Waits until no prepare of a project runs or is queued, and returns the project. */
async function waitForPrepare(apiUrl: string, requested: Project): Promise<Project> {
  const {name} = requested;
  let project = requested;
  let failedPollCount = 0;
  while (project.prepareState !== 'idle') {
    if (project.paused && project.prepareState === 'queued') {
      throw new CliError(
        `Project ${name} was paused. Its prepare stays queued until the project continues`,
      );
    }
    await sleep(POLL_MS);
    try {
      project = await fetchProject(apiUrl, name);
      failedPollCount = 0;
    } catch (error) {
      const isRefused = error instanceof ApiError && error.status < 500;
      failedPollCount++;
      if (!(error instanceof CliError) || isRefused || failedPollCount > MAX_FAILED_POLLS) {
        throw error;
      }
    }
  }
  return project;
}
