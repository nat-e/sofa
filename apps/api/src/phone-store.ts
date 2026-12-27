import type {MacCpu, PhonePlatform, WorkspaceState} from '@sofa/contract';
import type {Database, Transaction} from './database.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {
  createMessageTx,
  isMessageable,
  lockWorkspaceTx,
  type MessageDelivery,
} from './workspace-store.ts';

/** A phone that a workspace has, or waits for. */
export interface PhoneLoan {
  id: string;
  workspaceId: string;
  platform: PhonePlatform;
  state: 'waiting' | 'held';
  /** Whether an iPhone has every service of iOS. */
  full: boolean;
  /** Simlock's ID for the loan, or null while it waits. */
  leaseId: string | null;
  /** The time at which the workspace got the phone, or null while it waits. */
  heldAt: Date | null;
  /** The ports of the workspace that the phone reaches. */
  ports: number[];
  /** Whether its workspace has ended, or sleeps while it has the phone. */
  isAbandoned: boolean;
}

/** The phone that a workspace asks for. */
export interface PhoneWish {
  workspaceId: string;
  platform: PhonePlatform;
  /** Whether an iPhone must have every service of iOS. Without it, that of an open loan stays. */
  full?: boolean;
  /** The ports of the workspace that the phone reaches. Without them, those of an open loan stay. */
  ports?: readonly number[];
}

type Orm = Transaction['orm'];

/** Returns the query of all loans that have not ended, with their ports. */
function selectOpenLoans(orm: Orm) {
  return orm.public.PhoneLoan.where(({state}) => state.neq('ended'))
    .select('id', 'workspaceId', 'platform', 'state', 'full', 'leaseId', 'heldAt')
    .include('ports', ports => ports.select('port').orderBy(({port}) => port.asc()))
    .include('workspace', workspace => workspace.select('state', 'wakeRequested'));
}

type OpenLoanRow = NonNullable<Awaited<ReturnType<ReturnType<typeof selectOpenLoans>['first']>>>;

function toLoan({state: storedState, ports, workspace, ...loan}: OpenLoanRow): PhoneLoan {
  const state = storedState === 'held' ? 'held' : 'waiting';
  return {
    ...loan,
    state,
    ports: ports.map(({port}) => port),
    // Postgres does not allow a missing workspace, which the types cannot tell
    isAbandoned: workspace === null || isAbandoned(state, workspace),
  };
}

/**
 * Returns the open loan of a workspace for a platform, after it puts the workspace in line if there is
 * none. An open loan keeps its place, and gets the ports of the wish.
 *
 * @throws {WorkspaceRefusalError} If the workspace does not run, or borrows another kind of iPhone.
 * @throws {DatabaseUnavailableError}
 */
export function openPhoneLoan(
  database: Database,
  {workspaceId, platform, full, ports}: PhoneWish,
): Promise<PhoneLoan> {
  return database.run(client =>
    client.transaction(async tx => {
      // Concurrent calls of the workspace wait here, and then find the loan that this one stores
      const workspace = await lockWorkspaceTx(tx, workspaceId);
      if (workspace?.state !== 'running') {
        throw new WorkspaceRefusalError(
          'WORKSPACE_NOT_RUNNING',
          'Only a workspace that runs can borrow a phone',
        );
      }
      const open = await tx.orm.public.PhoneLoan.where({workspaceId, platform})
        .where(({state}) => state.neq('ended'))
        .select('id', 'full')
        .forUpdate()
        .first();
      if (open && full !== undefined && full !== open.full) {
        throw new WorkspaceRefusalError(
          'PHONE_ALREADY_BORROWED',
          `This workspace already borrows ${open.full ? 'a full iPhone' : 'an iPhone that is not full'}. Return it first`,
        );
      }
      const {id} =
        open ??
        (await tx.orm.public.PhoneLoan.select('id').create({
          workspaceId,
          platform,
          full: full ?? false,
        }));
      if (ports) {
        await tx.orm.public.PhoneLoanPort.where({loanId: id}).deleteAndCount();
        await tx.orm.public.PhoneLoanPort.createAndCount(ports.map(port => ({loanId: id, port})));
      }
      const loan = await selectOpenLoans(tx.orm).where({id}).first();
      if (!loan) {
        throw new Error(`Phone loan ${id} is missing`);
      }
      return toLoan(loan);
    }),
  );
}

/**
 * Returns all open loans, those that wait longest first.
 *
 * @throws {DatabaseUnavailableError}
 */
export function listOpenPhoneLoans(database: Database): Promise<PhoneLoan[]> {
  return database.run(async client => {
    const rows = await selectOpenLoans(client.orm)
      .orderBy([loan => loan.createdAt.asc(), loan => loan.id.asc()])
      .all();
    return rows.map(row => toLoan(row));
  });
}

/**
 * Returns why the last loan of a workspace for a platform ended, or null if there was none.
 *
 * @throws {DatabaseUnavailableError}
 */
export function findLastEndReason(
  database: Database,
  workspaceId: string,
  platform: PhonePlatform,
): Promise<string | null> {
  return database.run(async client => {
    const last = await client.orm.public.PhoneLoan.where({workspaceId, platform, state: 'ended'})
      .select('endReason')
      .orderBy([loan => loan.createdAt.desc(), loan => loan.id.desc()])
      .first();
    return last?.endReason ?? null;
  });
}

/** The phone that a loan got. */
interface HeldPhone {
  leaseId: string;
  cpu: MacCpu;
}

/** The news about a loan for its workspace. */
export interface LoanNews {
  text: string;
  /** Whether a call of the workspace waits for it, so that it needs no message while it runs. */
  isAwaited: boolean;
}

/** The outcome of giving a phone to a loan that waits, or of ending it. Nothing changed if not settled. */
export type LoanSettlement =
  | {settled: false}
  | {
      settled: true;
      /** The message with the news, for `WorkspaceManager.finishDelivery`. Null if none was stored. */
      delivery: MessageDelivery | null;
    };

/** An error that undoes the transaction of a loan which can no longer change. Never leaves this file. */
class LoanChangedError extends Error {
  override readonly name = 'LoanChangedError';
}

/**
 * Gives a phone to the loan that waited for it, and sends the news to its workspace, which wakes it if it
 * sleeps. Does not settle the loan if it no longer waits, or its workspace neither runs nor can wake.
 *
 * @throws {DatabaseUnavailableError}
 */
export function holdPhoneLoan(
  database: Database,
  loan: PhoneLoan,
  {leaseId, cpu}: HeldPhone,
  news: LoanNews,
): Promise<LoanSettlement> {
  return settleWaitingLoan(database, loan, news, (tx, workspace, delivery) => {
    const canUsePhone = workspace.state === 'running' || (delivery?.wakeState ?? null) !== null;
    if (!canUsePhone) {
      throw new LoanChangedError('The workspace cannot use the phone');
    }
    return tx.orm.public.PhoneLoan.where({id: loan.id, state: 'waiting'}).updateAndCount({
      state: 'held',
      leaseId,
      cpu,
      heldAt: new Date(),
    });
  });
}

/**
 * Ends a loan whose phone cannot start, and sends the news to its workspace like `holdPhoneLoan`. Does not
 * settle the loan if it no longer waits.
 *
 * @throws {DatabaseUnavailableError}
 */
export function failPhoneLoan(
  database: Database,
  loan: PhoneLoan,
  endReason: string,
  news: LoanNews,
): Promise<LoanSettlement> {
  return settleWaitingLoan(database, loan, news, tx =>
    tx.orm.public.PhoneLoan.where({id: loan.id, state: 'waiting'}).updateAndCount({
      state: 'ended',
      endReason,
    }),
  );
}

type LockedWorkspace = NonNullable<Awaited<ReturnType<typeof lockWorkspaceTx>>>;

/**
 * Stores a message with the news to the workspace of a loan, if it needs and can get one, and runs
 * `settle` in the same transaction. Stores nothing if `settle` changes no loan or throws a
 * `LoanChangedError`.
 */
async function settleWaitingLoan(
  database: Database,
  {workspaceId}: PhoneLoan,
  {text, isAwaited}: LoanNews,
  settle: (
    tx: Transaction,
    workspace: LockedWorkspace,
    delivery: MessageDelivery | null,
  ) => Promise<number>,
): Promise<LoanSettlement> {
  try {
    return await database.run(client =>
      client.transaction(async tx => {
        // Before the loan, like in all transactions
        const workspace = await lockWorkspaceTx(tx, workspaceId);
        // A call that waits cannot keep its workspace awake
        const needsMessage = !isAwaited || workspace?.state !== 'running';
        const delivery =
          workspace && needsMessage ? await tellWorkspaceTx(tx, workspace, text) : null;
        if (!workspace || (await settle(tx, workspace, delivery)) === 0) {
          throw new LoanChangedError('The loan no longer waits');
        }
        return {settled: true, delivery};
      }),
    );
  } catch (error) {
    if (error instanceof LoanChangedError) {
      return {settled: false};
    }
    throw error;
  }
}

/** Stores a message to a locked workspace, or returns null if it can get none, as a job cannot. */
async function tellWorkspaceTx(
  tx: Transaction,
  workspace: LockedWorkspace,
  message: string,
): Promise<MessageDelivery | null> {
  if (!isMessageable(workspace)) {
    return null;
  }
  try {
    return await createMessageTx(tx, workspace, message, 'event');
  } catch (error) {
    // It sleeps, and its project is paused
    if (error instanceof WorkspaceRefusalError) {
      return null;
    }
    throw error;
  }
}

/**
 * Ends a loan. Returns whether this call did, and not an earlier one.
 *
 * @throws {DatabaseUnavailableError}
 */
export function endPhoneLoan(database: Database, id: string, endReason: string): Promise<boolean> {
  return database.run(async client => {
    const count = await client.orm.public.PhoneLoan.where({id})
      .where(({state}) => state.neq('ended'))
      .updateAndCount({state: 'ended', endReason});
    return count > 0;
  });
}

/**
 * Ends all loans that have a phone. Those that wait keep their place in line.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function endHeldPhoneLoans(database: Database, endReason: string): Promise<void> {
  await database.run(client =>
    client.orm.public.PhoneLoan.where({state: 'held'}).updateAndCount({state: 'ended', endReason}),
  );
}

/**
 * Returns whether the workspace of a loan can no longer use it. One that sleeps keeps its place in line,
 * as its turn wakes it, but not its phone, unless it is about to wake.
 */
function isAbandoned(
  loanState: PhoneLoan['state'],
  {state, wakeRequested}: {state: WorkspaceState; wakeRequested: boolean},
): boolean {
  switch (state) {
    case 'failed':
    case 'archived':
    case 'proposed':
      return true;
    case 'asleep':
      return loanState === 'held';
    case 'sleeping':
      return loanState === 'held' && !wakeRequested;
    case 'queued':
    case 'starting':
    case 'running':
      return false;
  }
}
