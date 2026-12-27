import type {RealAndroidState} from '@sofa/contract';
import {describeError, log} from './log.ts';

const REQUEST_TIMEOUT_MS = 5_000;

/** The most alerts to send at the same time. More are dropped. */
const MAX_IN_FLIGHT = 32;

/** The states of the real Android phone that only the user can end. */
export type RealPhoneProblem = Extract<RealAndroidState, 'unplugged' | 'untrusted' | 'quarantined'>;

/**
 * Something the user should know about on their phone. It only has names, as others can read what
 * goes through `ntfy`: never add a prompt, a question, an error or a secret.
 */
export type Alert =
  | {kind: 'provider_login'; provider: string}
  | {
      kind:
        | 'workspace_waiting'
        | 'workspace_failed'
        | 'workspace_proposed'
        // Has no item in the inbox: the workspace only stays asleep
        | 'workspace_wake_limit';
      workspaceName: string;
      projectName: string;
    }
  // Has no item in the inbox: `sofa status` shows it
  | {kind: 'mac_away'}
  // Has no item in the inbox either, for the same reason
  | {kind: 'real_phone_unavailable'; state: RealPhoneProblem}
  | {kind: 'prepare_failed'; projectName: string}
  | {kind: 'schedule_paused'; scheduleName: string; projectName: string}
  | {kind: 'rule_paused'; ruleName: string; projectName: string};

/** The appearance of a kind of alert in the `ntfy` app. */
interface AlertStyle {
  /** In ASCII, since it goes in a header. */
  title: string;
  priority: 'default' | 'high';
  /** The name of an emoji. */
  tag: string;
}

const STYLES: Record<Alert['kind'], AlertStyle> = {
  provider_login: {title: 'Login needed', priority: 'high', tag: 'key'},
  workspace_waiting: {title: 'Workspace is waiting', priority: 'default', tag: 'question'},
  workspace_failed: {title: 'Workspace failed', priority: 'high', tag: 'rotating_light'},
  workspace_proposed: {title: 'Workspace proposed', priority: 'default', tag: 'bulb'},
  workspace_wake_limit: {title: 'Workspace stays asleep', priority: 'default', tag: 'zzz'},
  mac_away: {title: 'Mac for phones is away', priority: 'default', tag: 'iphone'},
  real_phone_unavailable: {
    title: 'Real Android phone unavailable',
    priority: 'default',
    tag: 'iphone',
  },
  prepare_failed: {title: 'Prepared copy failed', priority: 'default', tag: 'warning'},
  schedule_paused: {title: 'Schedule paused', priority: 'default', tag: 'pause_button'},
  rule_paused: {title: 'Event rule paused', priority: 'default', tag: 'pause_button'},
};

/** The problems of the real Android phone, in words. */
const REAL_PHONE_PROBLEM_LABELS: Record<RealPhoneProblem, string> = {
  unplugged: 'unplugged',
  untrusted: 'needs USB debugging approval',
  quarantined: 'quarantined after cleanup failed',
};

/** The `ntfy` topic that alerts go to. Whoever knows its URL can read them. */
interface NtfyTopic {
  url: URL;
  token: string | null;
}

/** A background sender of alerts, at most once each. */
export interface Alerter {
  /** Sends an alert, without waiting for it. Never throws: a failure is only logged. */
  notify(alert: Alert): void;
  /**
   * Waits until all alerts are sent, and gives up on those that are not after `timeoutMs`, 2 seconds
   * by default.
   */
  drain(timeoutMs?: number): Promise<void>;
}

/**
 * Returns what sends alerts to the `ntfy` topic at `SOFA_NTFY_URL`, with `SOFA_NTFY_TOKEN` if it is
 * set. Without a URL, alerts are only logged.
 *
 * @throws {Error} If a variable is not valid. The message never contains the URL or the token.
 */
export function createAlerter(env: NodeJS.ProcessEnv): Alerter {
  const url = env.SOFA_NTFY_URL ?? '';
  const token = env.SOFA_NTFY_TOKEN ?? '';
  if (url === '') {
    if (token !== '') {
      throw new Error('SOFA_NTFY_TOKEN needs SOFA_NTFY_URL');
    }
    return new NtfyAlerter(null);
  }
  // fetch refuses other characters with an error that shows them
  if (token !== '' && !/^[\x21-\x7e]+$/.test(token)) {
    throw new Error('Invalid SOFA_NTFY_TOKEN: it must be printable ASCII without spaces');
  }
  return new NtfyAlerter({url: parseTopicUrl(url), token: token || null});
}

function parseTopicUrl(value: string): URL {
  // URL would drop or replace some of these characters, and an empty query or fragment
  const url = /[\s\p{Cc}\\?#]/u.test(value) ? null : URL.parse(value);
  const isTopic =
    url?.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    url.pathname
      .split('/')
      .slice(1)
      .every(segment => segment !== '');
  if (!isTopic) {
    throw new Error(
      'Invalid SOFA_NTFY_URL: it must be the https URL of a topic, without credentials, query, fragment or trailing /',
    );
  }
  return url;
}

/** An `Alerter` that sends to an `ntfy` topic, or only logs without one. */
class NtfyAlerter implements Alerter {
  private readonly topic: NtfyTopic | null;
  /** The alerts being sent. None of these promises rejects. */
  private readonly inFlight = new Set<Promise<void>>();
  private readonly shutdown = new AbortController();

  constructor(topic: NtfyTopic | null) {
    this.topic = topic;
  }

  notify(alert: Alert): void {
    const {kind} = alert;
    if (!this.topic) {
      log.info('Alert', {kind, subject: subjectOf(alert)});
      return;
    }
    if (this.inFlight.size >= MAX_IN_FLIGHT) {
      log.warn('Alert dropped, as too many are being sent', {kind});
      return;
    }
    const delivery = this.deliver(this.topic, alert).finally(() => {
      this.inFlight.delete(delivery);
    });
    this.inFlight.add(delivery);
  }

  async drain(timeoutMs = 2_000): Promise<void> {
    const expired = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      this.shutdown.abort();
      expired.resolve();
    }, timeoutMs);
    while (this.inFlight.size > 0 && !this.shutdown.signal.aborted) {
      await Promise.race([Promise.all(this.inFlight), expired.promise]);
    }
    clearTimeout(timer);
  }

  private async deliver({url, token}: NtfyTopic, alert: Alert): Promise<void> {
    const {kind} = alert;
    const {origin} = url;
    const {title, priority, tag} = STYLES[kind];
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Title': title,
          'Priority': priority,
          'Tags': tag,
          'User-Agent': 'sofa-api',
          ...(token === null ? {} : {Authorization: `Bearer ${token}`}),
        },
        body: subjectOf(alert),
        // Another server must not get the alert
        redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), this.shutdown.signal]),
      });
      // Frees the connection. The answer could repeat the topic, so nothing reads it
      await response.body?.cancel();
    } catch (error) {
      // Never log the error itself: its message, stack or cause can have the topic's URL
      log.warn('Alert not sent', {kind, origin, ...describeError(error)});
      return;
    }
    if (!response.ok) {
      log.warn('Alert refused', {kind, origin, status: response.status});
    }
  }
}

/** Returns the names in an alert as a line of text. */
function subjectOf(alert: Alert): string {
  switch (alert.kind) {
    case 'provider_login':
      return stripControls(alert.provider);
    case 'workspace_waiting':
    case 'workspace_failed':
    case 'workspace_proposed':
    case 'workspace_wake_limit':
      return stripControls(`${alert.workspaceName} (${alert.projectName})`);
    case 'mac_away':
      return 'A workspace waits for a phone or a build';
    case 'real_phone_unavailable':
      return `A workspace waits for the real Android phone (${REAL_PHONE_PROBLEM_LABELS[alert.state]})`;
    case 'prepare_failed':
      return stripControls(alert.projectName);
    case 'schedule_paused':
      return stripControls(`${alert.scheduleName} (${alert.projectName})`);
    case 'rule_paused':
      return stripControls(`${alert.ruleName} (${alert.projectName})`);
  }
}

function stripControls(text: string): string {
  return text.replaceAll(/\p{Cc}+/gu, '');
}
