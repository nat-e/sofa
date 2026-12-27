import {createWriteStream} from 'node:fs';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import type {ReadableStream} from 'node:stream/web';
import {
  type BuildLogAnswer,
  BuildLogAnswerSchema,
  type BuildLogPart,
  type BuildResult,
  type KeptOnMac,
  KeptOnMacSchema,
  type MacBuild,
  MacBuildSchema,
  type MacCpu,
} from '@sofa/contract';

/** The seconds that the API holds a request for a build when there is none. */
const POLL_SECONDS = 25;
const POLL_TIMEOUT_MS = 35_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** The time to download 200 MB over a slow line. */
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

/** An error thrown when the API answers a request with an error. */
export class ApiError extends Error {
  override readonly name: string = 'ApiError';
  /** The status of HTTP. */
  readonly status: number;

  constructor(status: number) {
    super(`The API answered HTTP ${status}`);
    this.status = status;
  }
}

/** An error thrown when the API refuses a request, which another try would not change. */
export class RefusedError extends ApiError {
  override readonly name = 'RefusedError';
}

interface RequestOptions {
  timeoutMs?: number;
  /** A value to send as JSON with `POST`. */
  body?: BuildLogPart | BuildResult;
}

/** The routes of the API for the Mac. All methods reject if it does not answer, or `signal` aborts. */
export class MacApi {
  private readonly url: string;
  private readonly signal: AbortSignal;

  /** Creates a client for the API at a URL without a slash at the end. */
  constructor(url: string, signal: AbortSignal) {
    this.url = url;
    this.signal = signal;
  }

  /** Waits for the next build. Returns null if there is none for a while. */
  async nextBuild(cpu: MacCpu): Promise<MacBuild | null> {
    const response = await this.request(`next?wait=${POLL_SECONDS}&cpu=${cpu}`, {
      timeoutMs: POLL_TIMEOUT_MS,
    });
    return response.status === 204 ? null : MacBuildSchema.parse(await response.json());
  }

  /**
   * Writes the source of a build to a file, after which the build runs for the API.
   *
   * @throws {RefusedError} If the build is no longer in line.
   */
  async downloadSource(buildId: string, path: string): Promise<void> {
    const response = await this.request(`builds/${buildId}/source`, {
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
    });
    if (!response.body) {
      throw new Error('The API answered without the files');
    }
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: the same class, whose types for browsers differ
    const body = response.body as ReadableStream<Uint8Array>;
    await pipeline(Readable.fromWeb(body), createWriteStream(path, {mode: 0o600}));
  }

  /** Sends a part of the log of a build. */
  async sendLog(buildId: string, part: BuildLogPart): Promise<BuildLogAnswer> {
    const response = await this.request(`builds/${buildId}/log`, {body: part});
    return BuildLogAnswerSchema.parse(await response.json());
  }

  /** Says how a build ended. */
  async sendResult(buildId: string, result: BuildResult): Promise<void> {
    const response = await this.request(`builds/${buildId}/result`, {body: result});
    await response.body?.cancel();
  }

  /** Returns the workspaces and builds whose files to keep. */
  async listKept(): Promise<KeptOnMac> {
    return KeptOnMacSchema.parse(await (await this.request('keep')).json());
  }

  private async request(
    path: string,
    {body, timeoutMs = REQUEST_TIMEOUT_MS}: RequestOptions = {},
  ): Promise<Response> {
    const response = await fetch(`${this.url}/mac/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: body ? {'content-type': 'application/json'} : {},
      body: body && JSON.stringify(body),
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (response.ok) {
      return response;
    }
    await response.body?.cancel();
    const {status} = response;
    throw status >= 400 && status < 500 ? new RefusedError(status) : new ApiError(status);
  }
}
