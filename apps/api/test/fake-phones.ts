import type {MacCpu, MacState, RealAndroidState} from '@sofa/contract';
import {
  type MacStatus,
  type Phone,
  type PhoneDriver,
  type PhoneLease,
  type PhoneRequest,
  PhoneUnavailableError,
} from '../src/phone-driver.ts';

/** A phone that says what it was asked to do. */
export class FakePhone implements Phone {
  readonly leaseId: string;
  readonly cpu: MacCpu;
  readonly description: string;
  readonly calls: string[] = [];
  /** The ports of each call of `setPorts`. */
  readonly portCalls: Array<readonly number[]> = [];
  isClosed = false;
  /** Runs before a method does its work, and makes it fail by throwing. */
  before: (method: string, signal?: AbortSignal) => Promise<void> | void = () => undefined;

  constructor(leaseId: string, real: boolean) {
    this.leaseId = leaseId;
    this.cpu = real ? 'arm64' : 'x86_64';
    this.description = real ? 'SM-S901B, Android API 35, real phone' : 'iPhone 17, iOS 26.2';
  }

  async setPorts(ports: readonly number[], signal?: AbortSignal): Promise<void> {
    this.portCalls.push(ports);
    await this.before('setPorts', signal);
  }

  async install(path: string): Promise<void> {
    await this.record('install', path);
  }

  async open(target: object): Promise<{text: string}> {
    return {text: await this.record('open', target)};
  }

  async look(options: {picture: boolean}) {
    const text = await this.record('look', options);
    return {
      text,
      picture: options.picture ? {data: 'cGljdHVyZQ==', mimeType: 'image/png'} : undefined,
    };
  }

  tap(element: string): Promise<string> {
    return this.record('tap', element);
  }

  type(typed: object): Promise<string> {
    return this.record('type', typed);
  }

  scroll(direction: string, element: string | undefined): Promise<string> {
    return this.record('scroll', direction, element);
  }

  back(): Promise<string> {
    return this.record('back');
  }

  readLogs(): Promise<string> {
    return this.record('readLogs');
  }

  close(): void {
    this.isClosed = true;
  }

  private async record(method: string, ...args: unknown[]): Promise<string> {
    const call = [method, ...args.map(arg => JSON.stringify(arg) ?? 'none')].join(' ');
    this.calls.push(call);
    await this.before(method);
    return call;
  }
}

/** A Mac in memory with one phone for each slot, which start when the test says so. */
export class FakePhoneDriver implements PhoneDriver {
  macState: MacState = 'connected';
  /** The state of the real Android phone, which can only be lent while it is `ready`. */
  realAndroid: RealAndroidState = 'ready';
  /** The requests for a phone so far, in order. */
  readonly requests: PhoneRequest[] = [];
  /** The phones that started, in order. */
  readonly phones: FakePhone[] = [];
  /** The phones that Sofa has, by their lease. */
  readonly leases = new Map<string, string | null>();
  readonly returned: string[] = [];
  readonly renewed: string[] = [];
  isClosed = false;
  /** Runs while a phone starts, and makes it fail by throwing. */
  onStart: (request: PhoneRequest, signal: AbortSignal) => Promise<void> | void = () => undefined;
  /** Changes a phone that has started. */
  prepare: (phone: FakePhone) => void = () => undefined;
  /** Whether Simlock does not answer. */
  isDown = false;

  async getMacStatus(): Promise<MacStatus> {
    const state = this.isDown ? 'unknown' : this.macState;
    return state === 'connected' ? {state, realAndroid: this.realAndroid} : {state};
  }

  async startPhone(request: PhoneRequest, signal: AbortSignal): Promise<Phone> {
    this.requests.push(request);
    this.checkMac();
    if (request.real && this.realAndroid !== 'ready') {
      throw new PhoneUnavailableError('Simlock answered NO_CAPACITY');
    }
    request.onStarting();
    await this.onStart(request, signal);
    const phone = new FakePhone(`lease-${this.phones.length + 1}`, request.real);
    this.prepare(phone);
    this.phones.push(phone);
    this.leases.set(phone.leaseId, request.loanId);
    return phone;
  }

  async listLeases(): Promise<PhoneLease[]> {
    this.checkMac();
    return [...this.leases].map(([leaseId, loanId]) => ({leaseId, loanId}));
  }

  async renewLease(leaseId: string): Promise<boolean> {
    this.checkMac();
    this.renewed.push(leaseId);
    return this.leases.has(leaseId);
  }

  async returnPhone(leaseId: string): Promise<void> {
    this.checkMac();
    // Another try does nothing
    if (this.leases.delete(leaseId)) {
      this.returned.push(leaseId);
    }
  }

  async close(): Promise<void> {
    this.isClosed = true;
  }

  private checkMac(): void {
    if (this.isDown || this.macState !== 'connected') {
      throw new PhoneUnavailableError('No Mac');
    }
  }
}
