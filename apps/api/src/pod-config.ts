import type {PrepareConfig, WorkspaceConfig} from '@sofa/contract';
import type {Database} from './database.ts';
import {findPrepareInput, type PrepareRun} from './prepare-store.ts';
import {buildPreviewUrls} from './preview-url.ts';
import {readSecrets} from './project-secrets.ts';
import {findProject} from './project-store.ts';
import {findWorkspaceSettings, listDevTools} from './user-store.ts';
import {
  type AuthenticatedWorkspace,
  findWorkspace,
  findWorkspacePreviews,
} from './workspace-store.ts';

/** The parts of Sofa's own settings that the configs of workspaces depend on. */
interface WorkspaceConfigOptions {
  /** The key that the secrets of projects are encrypted with. */
  encryptionKey: Buffer;
  /** The key the gateway connects to pods with. Without it, pods run no SSH server. */
  gatewaySshPublicKey?: string;
  /** The domain that previews are under. Without it, pods do not know their previews' URLs. */
  previewDomain?: string;
  /** Whether workspaces can use the tools of Metorial. */
  hasOutpost: boolean;
}

/**
 * Returns what the pod of a workspace sets itself up from, or null if the workspace is gone.
 *
 * @throws {SecretUnreadableError}
 * @throws {DatabaseUnavailableError}
 */
export async function findWorkspaceConfig(
  database: Database,
  {id, userId, projectId, projectName}: AuthenticatedWorkspace,
  {encryptionKey, gatewaySshPublicKey, previewDomain, hasOutpost}: WorkspaceConfigOptions,
): Promise<WorkspaceConfig | null> {
  const [workspace, project, previews, settings, secrets] = await Promise.all([
    findWorkspace(database, id),
    findProject(database, projectName),
    findWorkspacePreviews(database, id),
    findWorkspaceSettings(database, userId),
    readSecrets(database, encryptionKey, projectId),
  ]);
  if (!workspace || !project || !previews) {
    return null;
  }

  const branches = new Map(workspace.branches.map(({repo, branch}) => [repo, branch]));
  const previewUrls =
    previewDomain === undefined
      ? []
      : buildPreviewUrls(project.previews, previews.previewToken, previewDomain);
  return {
    name: workspace.name,
    // A repo added to the project since then has no branch in this workspace
    repos: project.repos.flatMap(({name, url, defaultBranch}) => {
      const branch = branches.get(name);
      return branch === undefined ? [] : [{name, url, defaultBranch, branch}];
    }),
    setupCommand: project.setupCommand,
    devCommand: project.devCommand,
    instructions: project.instructions,
    settings,
    // Sofa's own variables win over a secret with the same name
    environment: {
      ...secrets,
      SOFA_WORKSPACE_ID: id,
      SOFA_WORKSPACE_NAME: workspace.name,
      SOFA_PROJECT_NAME: project.name,
      ...Object.fromEntries(previewUrls.map(({name, url}) => [previewVariableName(name), url])),
    },
    hasTools: hasOutpost && project.toolsUrl !== null,
    gatewaySshPublicKey: gatewaySshPublicKey ?? null,
  };
}

/**
 * Returns what the pod of a prepare works from, or null if the prepare no longer runs.
 *
 * @throws {SecretUnreadableError}
 * @throws {DatabaseUnavailableError}
 */
export async function findPrepareConfig(
  database: Database,
  prepare: PrepareRun,
  encryptionKey: Buffer,
): Promise<PrepareConfig | null> {
  const [input, devTools, environment] = await Promise.all([
    findPrepareInput(database, prepare),
    listDevTools(database),
    readSecrets(database, encryptionKey, prepare.projectId),
  ]);
  if (!input) {
    return null;
  }
  const {repos, setupCommand} = input.project;
  return {
    repos: repos.map(({name, url, defaultBranch}) => ({name, url, defaultBranch})),
    setupCommand,
    devTools,
    environment,
  };
}

/** Returns the name of the variable with the URL of a preview, such as `SOFA_PREVIEW_URL_WEB`. */
function previewVariableName(previewName: string): string {
  return `SOFA_PREVIEW_URL_${previewName.toUpperCase().replaceAll('-', '_')}`;
}
