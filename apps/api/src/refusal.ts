import type {AutonomousKind} from '@sofa/contract';

/** The reasons to refuse to create or change a workspace or a schedule, or to connect to one. */
export type WorkspaceRefusalCode =
  | 'PROJECT_PAUSED'
  | 'SCHEDULE_ALREADY_EXISTS'
  | 'SCHEDULE_ALREADY_RUNNING'
  | 'SOFA_PAUSED'
  | 'WORKSPACE_ALREADY_EXISTS'
  | 'WORKSPACE_NOT_ATTACHABLE'
  | 'WORKSPACE_NOT_FAILED'
  | 'WORKSPACE_NOT_MESSAGEABLE'
  | 'WORKSPACE_NOT_RUNNING'
  | 'WORKSPACE_NOT_SLEEPABLE'
  | 'WORKSPACE_NOT_SYNCABLE'
  | 'WORKSPACE_NOT_WAKEABLE';

/** An error thrown when the state of a workspace, schedule, project or Sofa does not allow a request. */
export class WorkspaceRefusalError extends Error {
  override readonly name = 'WorkspaceRefusalError';
  readonly code: WorkspaceRefusalCode;

  constructor(code: WorkspaceRefusalCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

/** Returns the name of a kind for the message of a refusal, such as `a scheduled job`. */
export function describeAutonomousKind(kind: AutonomousKind): string {
  return kind === 'job' ? 'a scheduled job' : 'a triage';
}

/** Returns the error that keeps the workspaces and prepares of a project from starting, or null. */
export function findPause(
  settings: {paused: boolean},
  project: {name: string; paused: boolean},
): WorkspaceRefusalError | null {
  if (settings.paused) {
    return new WorkspaceRefusalError('SOFA_PAUSED', 'Sofa is paused');
  }
  return project.paused
    ? new WorkspaceRefusalError('PROJECT_PAUSED', `Project ${project.name} is paused`)
    : null;
}
