import {MAX_BUILD_LOG_PART_LENGTH} from '@sofa/contract';
import type {MacApi} from './api.ts';

/**
 * The log of a build, which goes to the API in parts. Keeps what the API did not get, but only the end of
 * it, as the agent sees no more.
 */
export class BuildLog {
  private readonly api: MacApi;
  private readonly buildId: string;
  /** What the API may not have yet. */
  private pending = '';
  /** The number of characters before `pending`. */
  private offset = 0;

  constructor(api: MacApi, buildId: string) {
    this.api = api;
    this.buildId = buildId;
  }

  append(text: string): void {
    const all = this.pending + text;
    this.pending = all.slice(-MAX_BUILD_LOG_PART_LENGTH);
    this.offset += all.length - this.pending.length;
  }

  /**
   * Sends what is new, even if that is nothing. Returns whether the API wants the build to stop.
   *
   * @throws {Error} If the API does not answer. The next call then sends it.
   */
  async send(): Promise<boolean> {
    const {pending: text, offset} = this;
    const {cancelled} = await this.api.sendLog(this.buildId, {offset, text});
    // More can have come meanwhile, and pushed out some of what was sent
    const end = offset + text.length;
    this.pending = this.pending.slice(Math.max(0, end - this.offset));
    this.offset = Math.max(this.offset, end);
    return cancelled;
  }
}
