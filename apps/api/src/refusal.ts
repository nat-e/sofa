import type {AutonomousKind} from '@sofa/contract';

/** The reasons to refuse to change or use a workspace, schedule, event rule, phone or build. */
export type WorkspaceRefusalCode =
  | 'BUILD_LIMIT_REACHED'
  | 'BUILD_NOT_FINISHED'
  | 'BUILD_NOT_FOUND'
  | 'CANNOT_MESSAGE_SELF'
  | 'DESK_TASK_LIMIT_REACHED'
  | 'EVENT_RULE_ALREADY_EXISTS'
  | 'NO_MAC'
  | 'NO_PHONE'
  | 'PHONES_NOT_CONFIGURED'
  | 'PHONE_ALREADY_BORROWED'
  | 'PROJECT_PAUSED'
  | 'PROPOSAL_LIMIT_REACHED'
  | 'REPO_NOT_FOUND'
  | 'SCHEDULE_ALREADY_EXISTS'
  | 'SCHEDULE_ALREADY_RUNNING'
  | 'WORKSPACE_ALREADY_EXISTS'
  | 'WORKSPACE_ARCHIVED'
  | 'WORKSPACE_LINK_ALREADY_OPEN'
  | 'WORKSPACE_NOT_ATTACHABLE'
  | 'WORKSPACE_NOT_FAILED'
  | 'WORKSPACE_NOT_MESSAGEABLE'
  | 'WORKSPACE_NOT_PROPOSED'
  | 'WORKSPACE_NOT_RUNNING'
  | 'WORKSPACE_NOT_SLEEPABLE'
  | 'WORKSPACE_NOT_SYNCABLE'
  | 'WORKSPACE_NOT_WAKEABLE';

/** An error thrown when the state of a workspace, schedule, rule, project, phone or build does not allow a request. */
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
export function findPause(project: {name: string; paused: boolean}): WorkspaceRefusalError | null {
  return project.paused
    ? new WorkspaceRefusalError('PROJECT_PAUSED', `Project ${project.name} is paused`)
    : null;
}
