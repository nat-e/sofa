import {
  type ClusterContainerStatus,
  type ClusterPreparePod,
  cannotStart,
  ranOutOfMemory,
} from './k8s.ts';
import {PREPARE_CONTAINER_NAME, PREPARE_INIT_CONTAINER_NAME} from './workspace-manifests.ts';

/** The time a prepare can lack a pod: more than its job needs to survive a crash. */
const POD_CREATION_TIMEOUT_MS = 180_000;
/** The time a prepare can take: a minute more than Kubernetes gives its pod. */
const PREPARE_TIMEOUT_MS = 1_860_000;

/**
 * The exit codes of a service that stopped by itself when asked to: 130 and 143 are those of a
 * program that `SIGINT` or `SIGTERM` ended. One that was killed, with 137, leaves damaged data.
 */
const CLEAN_EXIT_CODES: ReadonlySet<number | null> = new Set([0, 130, 143]);

/** The state of a prepare, with the reason if it failed. */
export type PrepareOutcome =
  {state: 'running'} | {state: 'succeeded'} | {state: 'failed'; reason: string};

/**
 * Returns the outcome of a prepare that has run for `elapsedMs`, from its pod, or null without one.
 * It only succeeds if its setup did, and if every service then stopped cleanly.
 */
export function judgePrepare(pod: ClusterPreparePod | null, elapsedMs: number): PrepareOutcome {
  if (pod?.phase === 'Succeeded') {
    const reason = findUncleanEnd(pod);
    return reason === null ? {state: 'succeeded'} : {state: 'failed', reason};
  }

  let reason: string | null;
  if (!pod) {
    reason = elapsedMs > POD_CREATION_TIMEOUT_MS ? 'Prepare pod is missing' : null;
  } else if (pod.phase === 'Failed') {
    reason = describePodFailure(pod);
  } else {
    reason = findFatalProblem(pod);
  }
  if (reason === null && elapsedMs > PREPARE_TIMEOUT_MS) {
    reason = 'Prepare did not finish within 30 minutes';
  }
  return reason === null ? {state: 'running'} : {state: 'failed', reason};
}

/** Returns the containers of a prepare's pod by their role. */
function sortContainers({initContainers, containers}: ClusterPreparePod) {
  return {
    init: initContainers.find(({name}) => name === PREPARE_INIT_CONTAINER_NAME),
    services: initContainers.filter(({name}) => name !== PREPARE_INIT_CONTAINER_NAME),
    setup: containers.find(({name}) => name === PREPARE_CONTAINER_NAME),
  };
}

/** Returns why the copy of a pod that succeeded is not safe to use, or null if it is. */
function findUncleanEnd(pod: ClusterPreparePod): string | null {
  const {init, services, setup} = sortContainers(pod);
  const failure = findOutOfMemory(pod) ?? findFailedStep(init, setup);
  if (failure !== null) {
    return failure;
  }
  if (init?.terminatedExitCode !== 0 || setup?.terminatedExitCode !== 0) {
    return 'Kubernetes does not say how the setup ended';
  }
  const unclean = services.find(
    ({terminatedExitCode}) => !CLEAN_EXIT_CODES.has(terminatedExitCode),
  );
  return unclean
    ? `Service ${unclean.name} did not stop cleanly (exit code ${unclean.terminatedExitCode ?? 'unknown'})`
    : null;
}

/** Returns why a pod failed. */
function describePodFailure(pod: ClusterPreparePod): string {
  const outOfMemory = findOutOfMemory(pod);
  if (outOfMemory !== null) {
    return outOfMemory;
  }
  if (pod.reason === 'DeadlineExceeded') {
    return 'Prepare did not finish within 30 minutes';
  }
  if (pod.reason === 'Evicted') {
    return pod.message ? `Pod evicted: ${pod.message}` : 'Pod evicted';
  }
  const {init, setup} = sortContainers(pod);
  const failure = `Pod failed (${pod.reason ?? 'Failed'})`;
  return findFailedStep(init, setup) ?? (pod.message ? `${failure}: ${pod.message}` : failure);
}

/** Returns why a pod that has not ended can no longer succeed, or null if it can. */
function findFatalProblem(pod: ClusterPreparePod): string | null {
  const outOfMemory = findOutOfMemory(pod);
  if (outOfMemory !== null) {
    return outOfMemory;
  }
  const blocked = [...pod.initContainers, ...pod.containers].find(
    container => container.waitingReason === 'CrashLoopBackOff' || cannotStart(container),
  );
  if (blocked) {
    return `Container ${blocked.name} failed to start (${blocked.waitingReason})`;
  }
  // The pod runs on while its services stop, but a failed setup is only certain once it has ended
  return findFailedStep(sortContainers(pod).init);
}

function findOutOfMemory({initContainers, containers}: ClusterPreparePod): string | null {
  const container = [...initContainers, ...containers].find(status => ranOutOfMemory(status));
  return container ? `Out of memory (container: ${container.name})` : null;
}

/** Returns the failure of the clone or of the setup, or null if neither is known to have failed. */
function findFailedStep(
  init: ClusterContainerStatus | undefined,
  setup?: ClusterContainerStatus,
): string | null {
  if (init?.terminatedExitCode) {
    return `Container ${init.name} failed (exit code ${init.terminatedExitCode})`;
  }
  return setup?.terminatedExitCode ? `Setup failed (exit code ${setup.terminatedExitCode})` : null;
}
