import {describe, expect, it} from 'vitest';
import {containerStatus} from '../test/fake-cluster.ts';
import type {ClusterContainerStatus, ClusterPreparePod} from './k8s.ts';
import {judgePrepare} from './prepare-outcome.ts';

const MINUTE = 60_000;
const RUN_ID = '0197f3a0-0000-7000-8000-000000000003';

type Changes = Partial<ClusterContainerStatus>;

function exited(terminatedExitCode: number, terminatedReason = 'Error'): Changes {
  return {terminatedExitCode, terminatedReason};
}

/** Returns a pod that runs its setup next to two services, except for changes by container. */
function pod(
  changes: Partial<ClusterPreparePod> = {},
  containers: Record<string, Changes> = {},
): ClusterPreparePod {
  const status = (name: string, defaults: Changes = {}) =>
    containerStatus(name, {...defaults, ...containers[name]});
  return {
    uid: 'uid-1',
    name: `prep-${RUN_ID}`,
    runId: RUN_ID,
    createdAt: new Date(),
    deletionTimestamp: null,
    phase: 'Running',
    podIp: '10.0.0.1',
    reason: null,
    message: null,
    pvcClaimNames: [`prep-${RUN_ID}`],
    initContainers: [
      status('init-prepare', exited(0, 'Completed')),
      status('db'),
      status('radarr'),
    ],
    containers: [status('sofa-prepare')],
    ...changes,
  };
}

/** Returns a pod whose setup succeeded, and whose services stopped, except for `containers`. */
function succeeded(containers: Record<string, Changes> = {}): ClusterPreparePod {
  return pod(
    {phase: 'Succeeded'},
    {
      'db': exited(0, 'Completed'),
      'radarr': exited(143),
      'sofa-prepare': exited(0, 'Completed'),
      ...containers,
    },
  );
}

function failure(reason: string) {
  return {state: 'failed', reason};
}

describe('a pod that succeeded', () => {
  it.each([0, 130, 143])('is a success if a service stopped with %i', exitCode => {
    expect(judgePrepare(succeeded({db: exited(exitCode)}), MINUTE)).toEqual({state: 'succeeded'});
  });

  it.each([1, 2, 127, 134, 137, 139])('is a failure if a service stopped with %i', exitCode => {
    expect(judgePrepare(succeeded({radarr: exited(exitCode)}), MINUTE)).toEqual(
      failure(`Service radarr did not stop cleanly (exit code ${exitCode})`),
    );
  });

  it('is a failure if it is not known how a service stopped', () => {
    expect(judgePrepare(succeeded({db: {terminatedExitCode: null}}), MINUTE)).toEqual(
      failure('Service db did not stop cleanly (exit code unknown)'),
    );
  });

  it.each([
    ['db', exited(0, 'OOMKilled')],
    ['radarr', {...exited(0), restartCount: 1, lastTerminatedReason: 'OOMKilled'}],
    ['sofa-prepare', exited(0, 'OOMKilled')],
  ])('is a failure if %s ran out of memory with %j', (name, changes) => {
    expect(judgePrepare(succeeded({[name]: changes}), MINUTE)).toEqual(
      failure(`Out of memory (container: ${name})`),
    );
  });

  it('is a failure if the setup or the clone failed, or it is not known', () => {
    expect(judgePrepare(succeeded({'sofa-prepare': exited(3)}), MINUTE)).toEqual(
      failure('Setup failed (exit code 3)'),
    );
    expect(judgePrepare(succeeded({'init-prepare': exited(1)}), MINUTE)).toEqual(
      failure('Container init-prepare failed (exit code 1)'),
    );
    for (const missing of [{containers: []}, {initContainers: []}]) {
      expect(judgePrepare({...succeeded(), ...missing}, MINUTE).state).toBe('failed');
    }
  });

  it('is a success however late it is noticed', () => {
    expect(judgePrepare(succeeded(), 60 * MINUTE)).toEqual({state: 'succeeded'});
  });
});

describe('a pod that failed', () => {
  it.each<[string, Partial<ClusterPreparePod>, Record<string, Changes>, string]>([
    ['its setup fails', {}, {'sofa-prepare': exited(2)}, 'Setup failed (exit code 2)'],
    [
      'its clone fails',
      {},
      {'init-prepare': exited(1)},
      'Container init-prepare failed (exit code 1)',
    ],
    [
      'it runs out of memory, whatever else is wrong',
      {reason: 'DeadlineExceeded'},
      {'db': exited(137, 'OOMKilled'), 'sofa-prepare': exited(1)},
      'Out of memory (container: db)',
    ],
    [
      'it is late',
      {reason: 'DeadlineExceeded', message: 'Pod was active too long'},
      {'sofa-prepare': exited(143)},
      'Prepare did not finish within 30 minutes',
    ],
    [
      'it is evicted',
      {reason: 'Evicted', message: 'Low on disk'},
      {'sofa-prepare': exited(137)},
      'Pod evicted: Low on disk',
    ],
    ['nothing says why', {}, {}, 'Pod failed (Failed)'],
    [
      'only the pod says why',
      {reason: 'NodeLost', message: 'Gone'},
      {},
      'Pod failed (NodeLost): Gone',
    ],
  ])('says so when %s', (_name, changes, containers, reason) => {
    const failed = pod({phase: 'Failed', ...changes}, containers);
    expect(judgePrepare(failed, MINUTE)).toEqual(failure(reason));
  });
});

describe('a pod that has not ended', () => {
  it.each([
    'CrashLoopBackOff',
    'ImagePullBackOff',
    'InvalidImageName',
    'CreateContainerConfigError',
    'CreateContainerError',
    'RunContainerError',
  ])('fails on %s', waitingReason => {
    for (const phase of ['Pending', 'Running'] as const) {
      expect(judgePrepare(pod({phase}, {db: {waitingReason}}), MINUTE)).toEqual(
        failure(`Container db failed to start (${waitingReason})`),
      );
    }
  });

  it('fails when a service ran out of memory, even if it restarted', () => {
    const restarted = {restartCount: 1, lastTerminatedReason: 'OOMKilled'};

    expect(judgePrepare(pod({}, {db: restarted}), MINUTE)).toEqual(
      failure('Out of memory (container: db)'),
    );
  });

  it('fails when the clone failed', () => {
    expect(judgePrepare(pod({phase: 'Pending'}, {'init-prepare': exited(1)}), MINUTE)).toEqual(
      failure('Container init-prepare failed (exit code 1)'),
    );
  });

  it.each<[string, Partial<ClusterPreparePod>, Record<string, Changes>]>([
    ['its setup runs', {}, {}],
    ['nothing has started', {phase: 'Pending', initContainers: [], containers: []}, {}],
    ['an image is pulled again', {phase: 'Pending'}, {db: {waitingReason: 'ErrImagePull'}}],
    ['a service has restarted', {}, {db: {restartCount: 1, lastTerminatedExitCode: 1}}],
    [
      'its setup is done, and its services stop',
      {},
      {'sofa-prepare': exited(0, 'Completed'), 'radarr': exited(143)},
    ],
  ])('runs while %s', (_name, changes, containers) => {
    expect(judgePrepare(pod(changes, containers), 30 * MINUTE)).toEqual({state: 'running'});
  });

  it('fails after 31 minutes', () => {
    expect(judgePrepare(pod(), 31 * MINUTE)).toEqual({state: 'running'});
    expect(judgePrepare(pod(), 31 * MINUTE + 1)).toEqual(
      failure('Prepare did not finish within 30 minutes'),
    );
  });
});

it('gives a pod 3 minutes to appear', () => {
  expect(judgePrepare(null, 3 * MINUTE)).toEqual({state: 'running'});
  expect(judgePrepare(null, 3 * MINUTE + 1)).toEqual(failure('Prepare pod is missing'));
});
