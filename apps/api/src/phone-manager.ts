import type {MacStatus, RealAndroidState} from '@sofa/contract';
import type {RealPhoneProblem} from './alerts.ts';
import {ChangeWaiters} from './change-waiters.ts';
import type {Database} from './database.ts';
import {describeError, log} from './log.ts';
import {
  type Phone,
  type PhoneDriver,
  PhoneError,
  PhoneStartError,
  PhoneUnavailableError,
} from './phone-driver.ts';
import {
  endHeldPhoneLoans,
  endPhoneLoan,
  failPhoneLoan,
  findLastEndReason,
  holdPhoneLoan,
  type LoanNews,
  type LoanSettlement,
  listOpenPhoneLoans,
  openPhoneLoan,
  type PhoneChoice,
  type PhoneLoan,
  type PhoneWish,
} from './phone-store.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {RepeatingTask} from './repeating-task.ts';
import {toSingleLine} from './single-line.ts';
import type {WorkspaceManager} from './workspace-manager.ts';

/** The times a phone can take to start before its loan ends. */
const MAX_START_ATTEMPTS = 2;
/** The time that the address of a pod is used before Kubernetes is asked again. */
const POD_IP_TTL_MS = 5_000;

/** The phones that a workspace can have at the same time. Each has a line of its own. */
const PHONE_SLOTS = ['ios', 'android', 'android-real'] as const;
type PhoneSlot = (typeof PHONE_SLOTS)[number];

const PHONE_NAMES: Record<PhoneSlot, string> = {
  'ios': 'iPhone',
  'android': 'Android phone',
  'android-real': 'real Android phone',
};

function slotOf({platform, real}: PhoneChoice): PhoneSlot {
  return platform === 'android' && real ? 'android-real' : platform;
}

/** The times that the manager waits, to change in tests. */
export interface PhoneTimings {
  /** The time between two looks at the line. */
  passIntervalMs: number;
  /** The longest time that a call waits for a phone. */
  borrowWaitMs: number;
  /** The time without a call after which a phone is taken back. */
  idleMs: number;
  /** The time that a workspace can keep a phone while another one waits. */
  turnMs: number;
  /** The time between two renewals of a loan at Simlock. */
  renewIntervalMs: number;
  /** The time that a workspace waits without a Mac, or for a real phone, before the user is alerted. */
  macAlertMs: number;
}

const DEFAULT_TIMINGS: PhoneTimings = {
  passIntervalMs: 5_000,
  borrowWaitMs: 20_000,
  idleMs: 5 * 60_000,
  turnMs: 30 * 60_000,
  renewIntervalMs: 60_000,
  macAlertMs: 10 * 60_000,
};

interface PhoneManagerOptions {
  database: Database;
  driver: PhoneDriver;
  workspaces: WorkspaceManager;
  /** The listener that alerts the user to a Mac that is away while a workspace waits for a phone. */
  onMacAway: () => void;
  /** The listener that alerts the user to a problem of the real phone while a workspace waits for it. */
  onRealPhoneUnavailable: (state: RealPhoneProblem) => void;
  timings?: Partial<PhoneTimings>;
}

/** A phone that a workspace has. */
interface HeldPhone {
  loan: PhoneLoan;
  phone: Phone;
  /** The ports that the phone reaches. */
  ports: readonly number[];
  /** The reason that it does not reach them, or null if it does. */
  portProblem: string | null;
  /** The calls that use it now. */
  activeCalls: number;
  /** The end of the last call, in milliseconds since 1970. */
  lastUsedAt: number;
  /** The last renewal of its loan, in milliseconds since 1970. */
  renewedAt: number;
}

/** A phone that starts. */
interface StartingPhone {
  loanId: string;
  controller: AbortController;
  /** The end of the start, whatever its outcome. Never rejects. */
  done: Promise<void>;
}

/** The answer to a workspace that has got a phone. */
interface ReadyPhone {
  state: 'ready';
  /** The model and the version of its system. */
  description: string;
  ports: readonly number[];
  /** The reason that the phone does not reach the ports, or null if it does. */
  portProblem: string | null;
}

/** The answer to a workspace that waits for a phone. */
export interface PlaceInLine {
  state: 'waiting';
  /** The place in line, from 1. */
  position: number;
  isStarting: boolean;
  /** Whether no Mac is connected. */
  isMacAway: boolean;
  /** The state of the real Android phone at the last try, if the workspace waits for that one. */
  realAndroidState?: RealAndroidState;
}

/** The answer to a workspace that asks for a phone: the phone, or its place in line. */
export type BorrowResult = ReadyPhone | PlaceInLine;

/**
 * The manager that lends phones to workspaces, one for each slot at a time. The line is in Postgres
 * and survives a restart. The phones do not, as the keys to them are only in memory.
 */
export class PhoneManager {
  private readonly options: PhoneManagerOptions;
  private readonly timings: PhoneTimings;

  /** The phones that workspaces have, by the ID of their loan. */
  private readonly held = new Map<string, HeldPhone>();
  private readonly starting = new Map<PhoneSlot, StartingPhone>();
  /** The starts of each loan that failed. */
  private readonly failedStarts = new Map<string, number>();
  /** The calls that wait for a loan to change, by its ID. */
  private readonly waiters = new ChangeWaiters();

  /** The time since which a workspace waits without a Mac, or null. */
  private macAwaySince: number | null = null;
  /** Whether the user knows that the Mac is away. */
  private isMacAlertSent = false;

  /** The state of the real phone when it could last not be lent. Unknown once it can, or nobody waits. */
  private lastRealAndroidState?: RealAndroidState;
  /** The problem that keeps a workspace waiting for the real phone, or null. */
  private realPhoneProblem: {state: RealPhoneProblem; since: number; isAlertSent: boolean} | null =
    null;

  /** The look at the line that repeats. */
  private readonly passes: RepeatingTask;
  private isStopped = false;

  constructor(options: PhoneManagerOptions) {
    this.options = options;
    this.timings = {...DEFAULT_TIMINGS, ...options.timings};
    this.passes = new RepeatingTask(() => this.runPass(), {
      failureMessage: 'Could not serve the line for phones',
      intervalMs: this.timings.passIntervalMs,
    });
  }

  /**
   * Takes back the phones of an earlier process, which nobody can use anymore, and starts to serve the
   * line. Until then, workspaces only get a place in it.
   *
   * @throws {DatabaseUnavailableError}
   */
  async start(): Promise<void> {
    await endHeldPhoneLoans(this.options.database, 'Sofa restarted');
    this.passes.start();
  }

  /** Stops to serve the line, and forgets the phones. The next process returns them. */
  async stop(): Promise<void> {
    this.isStopped = true;
    const starts = [...this.starting.values()];
    for (const {controller} of starts) {
      controller.abort();
    }
    await Promise.all([this.passes.stop(), ...starts.map(({done}) => done)]);
    for (const {phone} of this.held.values()) {
      phone.close();
    }
    this.held.clear();
    await this.options.driver.close();
  }

  /** Returns whether a Mac is connected, and how its real Android phone is. */
  getMacStatus(): Promise<MacStatus> {
    return this.options.driver.getMacStatus();
  }

  /**
   * Lends a phone to a workspace, or puts the workspace in line and returns its place after a while. The
   * workspace then gets a message once the phone is ready, or cannot start. A job must ask again, as it
   * can get no message.
   *
   * @throws {WorkspaceRefusalError} If the workspace cannot borrow this phone, or it did not start.
   * @throws {DatabaseUnavailableError}
   */
  async borrow(wish: PhoneWish, signal: AbortSignal): Promise<BorrowResult> {
    const {database} = this.options;
    const {workspaceId, ports} = wish;
    const {id} = await openPhoneLoan(database, wish);
    this.passes.request();
    const wasHeld = this.held.has(id);
    if (!wasHeld) {
      await this.waiters.wait(id, this.timings.borrowWaitMs, signal);
    }
    const loans = this.held.has(id) ? [] : await listOpenPhoneLoans(database);

    // Only now, as the phone can become ready during the query
    const held = this.held.get(id);
    if (held) {
      held.lastUsedAt = Date.now();
      // Ports that have just failed at the start would only fail again
      const mustRetry = wasHeld && held.portProblem !== null;
      if (ports && (mustRetry || !isSameSet(ports, held.ports))) {
        await setPorts(held, ports, signal);
      }
      const {phone, portProblem} = held;
      return {state: 'ready', description: phone.description, ports: held.ports, portProblem};
    }

    const place = this.findPlace(id, slotOf(wish), loans);
    if (!place) {
      throw await this.explainMissing(workspaceId, wish);
    }
    return place;
  }

  /**
   * Takes back the phone of a workspace, or its place in line. Returns false if it had neither.
   *
   * @throws {DatabaseUnavailableError}
   */
  async giveBack(workspaceId: string, choice: PhoneChoice): Promise<boolean> {
    const loans = await listOpenPhoneLoans(this.options.database);
    const loan = loans.find(
      candidate => candidate.workspaceId === workspaceId && slotOf(candidate) === slotOf(choice),
    );
    if (loan) {
      await this.endLoan(loan, 'This workspace returned it');
    }
    return loan !== undefined;
  }

  /**
   * Returns what `act` does with the phone of a workspace, which counts as a use of it.
   *
   * @throws {WorkspaceRefusalError} If the workspace has no such phone.
   * @throws {PhoneError} If the phone does not do it.
   */
  async usePhone<Result>(
    workspaceId: string,
    choice: PhoneChoice,
    act: (phone: Phone) => Promise<Result>,
  ): Promise<Result> {
    const held = [...this.held.values()].find(
      ({loan}) => loan.workspaceId === workspaceId && slotOf(loan) === slotOf(choice),
    );
    if (!held) {
      throw await this.explainMissing(workspaceId, choice);
    }
    held.activeCalls++;
    try {
      return await act(held.phone);
    } catch (error) {
      if (error instanceof PhoneError && error.code === 'PHONE_LOST') {
        this.endLoanSoon(held.loan, 'The Mac took it back');
      }
      throw error;
    } finally {
      held.activeCalls--;
      held.lastUsedAt = Date.now();
    }
  }

  /** Takes back the phones of a workspace whose pod stops, without waiting for it. */
  revokeWorkspace(workspaceId: string): void {
    for (const {loan} of [...this.held.values()]) {
      if (loan.workspaceId === workspaceId) {
        this.endLoanSoon(loan, 'The workspace stopped');
      }
    }
    // Also ends the place in line of a workspace that has ended
    this.passes.request();
  }

  /** Returns the place in line of a loan, or null if it no longer waits for a phone. */
  private findPlace(
    loanId: string,
    slot: PhoneSlot,
    loans: readonly PhoneLoan[],
  ): PlaceInLine | null {
    const isStarting = this.starting.get(slot)?.loanId === loanId;
    if (isStarting && loans.some(({id, state}) => id === loanId && state === 'held')) {
      // `handOver` has stored the loan, but not finished
      return {state: 'waiting', position: 1, isStarting: true, isMacAway: false};
    }
    const waiting = loans.filter(loan => slotOf(loan) === slot && loan.state === 'waiting');
    const index = waiting.findIndex(({id}) => id === loanId);
    if (index === -1) {
      return null;
    }
    const isMacAway = this.macAwaySince !== null;
    return {
      state: 'waiting',
      position: index + 1,
      isStarting: isStarting && !isMacAway,
      isMacAway,
      realAndroidState: slot === 'android-real' ? this.lastRealAndroidState : undefined,
    };
  }

  /** Returns the error that says why a workspace has no phone. */
  private async explainMissing(
    workspaceId: string,
    choice: PhoneChoice,
  ): Promise<WorkspaceRefusalError> {
    const {database} = this.options;
    const slot = slotOf(choice);
    const name = PHONE_NAMES[slot];
    const isWaiting = (await listOpenPhoneLoans(database)).some(
      loan => loan.workspaceId === workspaceId && slotOf(loan) === slot,
    );
    if (isWaiting) {
      return new WorkspaceRefusalError('NO_PHONE', `The ${name} is not ready yet`);
    }
    const endReason = await findLastEndReason(database, workspaceId, choice);
    const reason =
      endReason === null ? '' : `. The last one was taken back or did not start: ${endReason}`;
    return new WorkspaceRefusalError(
      'NO_PHONE',
      `This workspace has no ${name}, so borrow one first${reason}`,
    );
  }

  /**
   * Ends the loans that must end, returns the phones that no loan needs, and starts one for the workspace
   * that has waited longest for each slot.
   */
  private async runPass(): Promise<void> {
    const loans = await listOpenPhoneLoans(this.options.database);
    const openIds = new Set(loans.map(({id}) => id));
    for (const {loan} of [...this.held.values()]) {
      if (!openIds.has(loan.id)) {
        this.forgetPhone(loan.id);
      }
    }
    for (const {loanId, controller} of this.starting.values()) {
      if (!openIds.has(loanId)) {
        controller.abort();
      }
    }

    const remaining: PhoneLoan[] = [];
    for (const loan of loans) {
      const endReason = this.findEndReason(loan, loans);
      if (endReason === null) {
        remaining.push(loan);
      } else {
        await this.endLoan(loan, endReason);
      }
    }
    await this.renewLoans();
    await this.returnLeftovers(remaining);

    if (this.isStopped) {
      return;
    }
    const waiting = remaining.filter(({id, state}) => state === 'waiting' && !this.held.has(id));
    for (const slot of PHONE_SLOTS) {
      const next = waiting.find(loan => slotOf(loan) === slot);
      const isLent = [...this.held.values()].some(({loan}) => slotOf(loan) === slot);
      if (next && !isLent && !this.starting.has(slot)) {
        this.startPhone(next);
      }
    }
    this.checkMac(waiting);
    this.checkRealPhone(waiting);
  }

  /** Returns why an open loan must end now, or null if it goes on. */
  private findEndReason(loan: PhoneLoan, loans: readonly PhoneLoan[]): string | null {
    const {id, state, heldAt, isAbandoned} = loan;
    const slot = slotOf(loan);
    if (isAbandoned) {
      return 'The workspace stopped';
    }
    if (state === 'waiting') {
      return null;
    }
    const held = this.held.get(id);
    if (!held) {
      // Its start has stored the loan, but not finished
      return this.starting.get(slot)?.loanId === id ? null : 'Sofa lost its connection to it';
    }
    const now = Date.now();
    const {idleMs, turnMs} = this.timings;
    if (held.activeCalls === 0 && now - held.lastUsedAt >= idleMs) {
      return `It was not used for ${toMinutes(idleMs)}`;
    }
    const isWanted = loans.some(other => slotOf(other) === slot && other.state === 'waiting');
    if (isWanted && heldAt !== null && now - heldAt.getTime() >= turnMs) {
      return `Another workspace waited, and this one had it for ${toMinutes(turnMs)}`;
    }
    return null;
  }

  /** Renews the loans at Simlock, and ends those that it has ended. */
  private async renewLoans(): Promise<void> {
    for (const held of [...this.held.values()]) {
      if (Date.now() - held.renewedAt < this.timings.renewIntervalMs) {
        continue;
      }
      let isRenewed: boolean;
      try {
        isRenewed = await this.options.driver.renewLease(held.phone.leaseId);
      } catch (error) {
        // Simlock keeps it for a while without this
        log.warn('Phone loan not renewed yet', {loanId: held.loan.id, ...describeError(error)});
        continue;
      }
      held.renewedAt = Date.now();
      if (!isRenewed) {
        await this.endLoan(held.loan, 'The Mac took it back');
      }
    }
  }

  /**
   * Returns the phones that Simlock lends for no open loan: one that was still starting when its loan
   * ended, or that could not be returned then.
   */
  private async returnLeftovers(loans: readonly PhoneLoan[]): Promise<void> {
    const {driver} = this.options;
    const neededIds = new Set(loans.map(({id}) => id));
    try {
      for (const {leaseId, loanId} of await driver.listLeases()) {
        if (loanId === null || !neededIds.has(loanId)) {
          await driver.returnPhone(leaseId);
          log.info('Phone without a loan returned', {loanId});
        }
      }
    } catch (error) {
      if (!(error instanceof PhoneUnavailableError)) {
        throw error;
      }
      // The next pass tries again
    }
  }

  /** Alerts the user once if workspaces have waited too long without a Mac. */
  private checkMac(waiting: readonly PhoneLoan[]): void {
    if (waiting.length === 0) {
      this.macAwaySince = null;
    }
    const isLong =
      this.macAwaySince !== null && Date.now() - this.macAwaySince >= this.timings.macAlertMs;
    if (isLong && !this.isMacAlertSent) {
      this.isMacAlertSent = true;
      this.options.onMacAway();
    }
  }

  /** Alerts the user once if workspaces have waited too long for a real phone that has a problem. */
  private checkRealPhone(waiting: readonly PhoneLoan[]): void {
    if (!waiting.some(loan => slotOf(loan) === 'android-real')) {
      this.forgetRealPhoneState();
    }
    const problem = this.realPhoneProblem;
    if (problem && !problem.isAlertSent && Date.now() - problem.since >= this.timings.macAlertMs) {
      problem.isAlertSent = true;
      this.options.onRealPhoneUnavailable(problem.state);
    }
  }

  private forgetRealPhoneState(): void {
    this.lastRealAndroidState = undefined;
    this.realPhoneProblem = null;
  }

  /** Starts a phone for a loan in the background. */
  private startPhone(loan: PhoneLoan): void {
    const {id: loanId, platform, real} = loan;
    const slot = slotOf(loan);
    const controller = new AbortController();
    const done = this.runStart(loan, controller.signal)
      .catch((error: Error) => {
        // Not the error itself, which can have the answer of a phone
        log.error('Phone not started', {loanId, platform, real, ...describeError(error)});
      })
      .then(() => {
        this.starting.delete(slot);
      });
    this.starting.set(slot, {loanId, controller, done});
  }

  /** Starts a phone, and gives it to the loan. The next pass tries again after most failures. */
  private async runStart(loan: PhoneLoan, signal: AbortSignal): Promise<void> {
    const {id: loanId, workspaceId, platform, real, full} = loan;
    const {driver} = this.options;
    const startedAt = performance.now();
    let phone: Phone;
    try {
      phone = await driver.startPhone(
        {
          loanId,
          platform,
          real,
          full,
          findHost: this.createHostFinder(workspaceId),
          onStarting: () => {
            this.macAwaySince = null;
            this.isMacAlertSent = false;
            if (real) {
              this.forgetRealPhoneState();
            }
          },
        },
        signal,
      );
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      if (error instanceof PhoneStartError) {
        await this.handleFailedStart(loan, error);
      } else if (error instanceof PhoneUnavailableError) {
        await this.handleUnavailable(loan, error);
      } else {
        throw error;
      }
      return;
    }
    const durationMs = Math.round(performance.now() - startedAt);
    log.info('Phone started', {loanId, workspaceId, platform, real, durationMs});
    try {
      await this.handOver(loan, phone);
    } catch (error) {
      // The next pass returns the phone or takes it over
      phone.close();
      throw error;
    }
  }

  /** Gives a phone that has started to the workspace that waits for it. */
  private async handOver(loan: PhoneLoan, phone: Phone): Promise<void> {
    const {database} = this.options;
    const {id: loanId} = loan;
    const now = Date.now();
    const held: HeldPhone = {
      loan: {...loan, state: 'held', leaseId: phone.leaseId, heldAt: new Date(now)},
      phone,
      ports: [],
      portProblem: null,
      activeCalls: 0,
      lastUsedAt: now,
      renewedAt: now,
    };
    // A call may have changed them since the start
    const current = (await listOpenPhoneLoans(database)).find(({id}) => id === loanId);
    await setPorts(held, current?.ports ?? []);

    const isSettled = await this.settleAndNotify(loan, formatReadyMessage(held), async news => {
      const settlement = await holdPhoneLoan(database, loan, phone, news);
      if (settlement.settled) {
        this.failedStarts.delete(loanId);
        this.held.set(loanId, held);
      }
      return settlement;
    });
    if (!isSettled) {
      phone.close();
      // It may only sleep and be unable to wake, and must not get a phone each time
      await this.endLoan(loan, 'The workspace could not use it');
      await this.returnToMac(phone.leaseId, loanId);
    }
  }

  /** Lets a loan try once more to start a phone, or ends it with the reason of the Mac. */
  private async handleFailedStart(loan: PhoneLoan, error: PhoneStartError): Promise<void> {
    const {id: loanId, platform, real} = loan;
    const reason = toSingleLine(error.message);
    const attempts = (this.failedStarts.get(loanId) ?? 0) + 1;
    log.warn('Phone could not start', {loanId, platform, real, attempts, reason});
    if (error.retryable && attempts < MAX_START_ATTEMPTS) {
      this.failedStarts.set(loanId, attempts);
      return;
    }
    this.failedStarts.delete(loanId);
    const text = `Sofa could not start the ${PHONE_NAMES[slotOf(loan)]} that you asked for: ${reason}`;
    await this.settleAndNotify(loan, text, news =>
      failPhoneLoan(this.options.database, loan, `The phone could not start: ${reason}`, news),
    );
  }

  /** Notes whether the Mac is away, or the phone has a problem or is only busy. The loan keeps its place. */
  private async handleUnavailable({id: loanId, real}: PhoneLoan, error: Error): Promise<void> {
    const {state, realAndroid} = await this.options.driver.getMacStatus();
    if (state !== 'connected') {
      // One alert is enough
      this.forgetRealPhoneState();
      if (this.macAwaySince === null) {
        this.macAwaySince = Date.now();
        log.warn('No Mac to start a phone', {loanId, reason: error.message});
      }
      this.waiters.notify(loanId);
      return;
    }

    this.macAwaySince = null;
    this.isMacAlertSent = false;
    if (!real) {
      return;
    }
    this.lastRealAndroidState = realAndroid;
    const problem = toRealPhoneProblem(realAndroid);
    if (problem === null) {
      // It is most likely free again before the call stops waiting
      this.realPhoneProblem = null;
      return;
    }
    if (this.realPhoneProblem) {
      this.realPhoneProblem.state = problem;
    } else {
      this.realPhoneProblem = {state: problem, since: Date.now(), isAlertSent: false};
      log.warn('Real phone cannot be lent', {loanId, state: problem});
    }
    this.waiters.notify(loanId);
  }

  /**
   * Runs `settle` for a loan that waits, and tells its workspace the outcome: through the call that waits
   * for it, or else with a message, if it can get one. Returns whether the loan was settled.
   */
  private async settleAndNotify(
    loan: PhoneLoan,
    text: string,
    settle: (news: LoanNews) => Promise<LoanSettlement>,
  ): Promise<boolean> {
    const {id: loanId, workspaceId} = loan;
    const {workspaces} = this.options;
    const isAwaited = this.waiters.has(loanId);
    const settlement = await settle({text, isAwaited});
    if (!settlement.settled) {
      return false;
    }

    const isAnswered = this.waiters.notify(loanId);
    try {
      if (settlement.delivery) {
        await workspaces.finishDelivery(settlement.delivery);
      } else if (isAwaited && !isAnswered) {
        // The call has just stopped waiting
        await workspaces.sendMessage(workspaceId, text, {source: 'event'});
      }
    } catch (error) {
      // A job can get none, and asks again
      if (!(error instanceof WorkspaceRefusalError)) {
        log.error('Workspace not told about a phone', {loanId, error});
      }
    }
    return true;
  }

  private endLoanSoon(loan: PhoneLoan, endReason: string): void {
    // Now, so that no other call uses it
    this.forgetPhone(loan.id);
    this.endLoan(loan, endReason).catch((error: Error) => {
      // The next pass ends it, as no phone belongs to it
      log.warn('Phone loan not ended yet', {loanId: loan.id, error});
    });
  }

  /**
   * Ends a loan, and returns its phone if it has one. A pass returns the phone later if the Mac does not
   * answer, or if the phone is still starting.
   */
  private async endLoan(loan: PhoneLoan, endReason: string): Promise<void> {
    const {id: loanId, workspaceId, platform, real} = loan;
    const leaseId = this.held.get(loanId)?.phone.leaseId ?? loan.leaseId;
    this.forgetPhone(loanId);
    this.failedStarts.delete(loanId);
    if (await endPhoneLoan(this.options.database, loanId, endReason)) {
      log.info('Phone loan ended', {loanId, workspaceId, platform, real, endReason});
    }
    const starting = this.starting.get(slotOf(loan));
    if (starting?.loanId === loanId) {
      starting.controller.abort();
    }
    this.waiters.notify(loanId);
    if (leaseId !== null) {
      await this.returnToMac(leaseId, loanId);
    }
    this.passes.request();
  }

  private forgetPhone(loanId: string): void {
    this.held.get(loanId)?.phone.close();
    this.held.delete(loanId);
  }

  private async returnToMac(leaseId: string, loanId: string): Promise<void> {
    try {
      await this.options.driver.returnPhone(leaseId);
    } catch (error) {
      log.warn('Phone not returned yet', {loanId, ...describeError(error)});
    }
  }

  /** Returns a function that finds the pod of a workspace, for each connection of its phone. */
  private createHostFinder(workspaceId: string): () => Promise<string | null> {
    let host: Promise<string | null> | undefined;
    let expiresAt = 0;
    return () => {
      if (!host || Date.now() >= expiresAt) {
        host = this.options.workspaces.findPodIp(workspaceId);
        expiresAt = Date.now() + POD_IP_TTL_MS;
      }
      return host;
    };
  }
}

/** Returns the problem that a state of the real phone is, or null if it needs nothing of the user. */
function toRealPhoneProblem(state: RealAndroidState | undefined): RealPhoneProblem | null {
  switch (state) {
    case 'unplugged':
    case 'untrusted':
    case 'quarantined':
      return state;
    case 'ready':
    case 'leased':
    case 'reclaiming':
    case undefined:
      return null;
  }
}

/** Makes a phone reach these ports of its workspace, or notes why it does not. */
async function setPorts(
  held: HeldPhone,
  ports: readonly number[],
  signal?: AbortSignal,
): Promise<void> {
  held.ports = ports;
  held.portProblem = null;
  try {
    await held.phone.setPorts(ports, signal);
  } catch (error) {
    if (!(error instanceof PhoneError)) {
      throw error;
    }
    held.portProblem = error.message;
  }
}

/** Returns the message to a workspace whose phone is ready. */
function formatReadyMessage({loan, phone, portProblem}: HeldPhone): string {
  const problem =
    portProblem === null ? '' : ` It does not reach the ports of this workspace: ${portProblem}.`;
  return `The ${PHONE_NAMES[slotOf(loan)]} that you asked for is ready (${phone.description}).${problem}`;
}

function isSameSet(ports: readonly number[], others: readonly number[]): boolean {
  return ports.length === others.length && ports.every(port => others.includes(port));
}

function toMinutes(ms: number): string {
  return `${Math.round(ms / 60_000)} minutes`;
}
