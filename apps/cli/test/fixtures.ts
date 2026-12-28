import {
  type ProjectConfig,
  ProjectConfigSchema,
  type Resources,
  type StatusResponse,
  type Workspace,
} from '@sofa/contract';
import type {Terminal} from '../src/terminal.ts';

/** The resources of the projects in tests. */
export const RESOURCES: Resources = {
  requests: {cpu: '250m', memory: '3Gi'},
  limits: {cpu: null, memory: '8Gi'},
  storage: '25Gi',
};

/** Returns the config of a project with these fields, the resources above and the other defaults. */
export function projectConfig(fields: {name: string; [field: string]: unknown}): ProjectConfig {
  return ProjectConfigSchema.parse({resources: RESOURCES, ...fields});
}

/** A running workspace with two repositories. */
export const FIX: Workspace = {
  id: '0197f3a0-0000-7000-8000-000000000000',
  name: 'fix-login',
  project: 'watch_club',
  user: null,
  kind: 'task',
  state: 'running',
  agentState: 'working',
  waitingFor: null,
  prompt: 'Fix the login',
  proposalSummary: null,
  failureReason: null,
  branches: [
    {repo: 'watch_club', branch: 'sofa/fix-login'},
    {repo: 'docs', branch: 'main'},
  ],
  scheduleId: null,
  eventRuleId: null,
  links: [],
  endedAt: null,
  autoWakesInARow: 0,
  autoWakeLimitedAt: null,
  lastActiveAt: '2026-12-25T10:00:00.000Z',
  createdAt: '2026-12-25T10:00:00.000Z',
  updatedAt: '2026-12-25T10:00:00.000Z',
};

/** The status of a control plane that works. */
export const STATUS: StatusResponse = {
  version: 'sha-1234567',
  minCliVersion: '0.6.0',
  database: 'ok',
};

/** An interactive terminal whose user does nothing. */
export const TERMINAL: Terminal = {
  isInteractive: true,
  canPrompt: true,
  readInput: () => Promise.reject(new Error('Nothing to read')),
  confirm: () => Promise.reject(new Error('Nothing to confirm')),
  promptLine: () => Promise.reject(new Error('Nothing to type')),
  notify: () => undefined,
  promptContinue: () => Promise.reject(new Error('Nothing to wait for')),
};
