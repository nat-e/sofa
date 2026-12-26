import type {StatusResponse, Workspace} from '@sofa/contract';
import type {Terminal} from '../src/terminal.ts';

/** A running workspace with two repositories. */
export const FIX: Workspace = {
  id: '0197f3a0-0000-7000-8000-000000000000',
  name: 'fix-login',
  project: 'watch_club',
  size: 'large',
  kind: 'task',
  state: 'running',
  agentState: 'working',
  waitingFor: null,
  prompt: 'Fix the login',
  failureReason: null,
  branches: [
    {repo: 'watch_club', branch: 'sofa/fix-login'},
    {repo: 'docs', branch: 'main'},
  ],
  scheduleId: null,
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
  minCliVersion: '0.2.0',
  database: 'ok',
  paused: false,
  maxLargeWorkspaces: 4,
};

/** An interactive terminal whose user does nothing. */
export const TERMINAL: Terminal = {
  isInteractive: true,
  readInput: () => Promise.reject(new Error('Nothing to read')),
  confirm: () => Promise.reject(new Error('Nothing to confirm')),
  notify: () => undefined,
  promptContinue: () => Promise.reject(new Error('Nothing to wait for')),
};
