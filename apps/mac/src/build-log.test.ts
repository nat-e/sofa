import {
  type BuildLogPart,
  BuildLogPartSchema,
  MAX_BUILD_LOG_OFFSET,
  MAX_BUILD_LOG_PART_LENGTH,
} from '@sofa/contract';
import {expect, it, vi} from 'vitest';
import {MacApi} from './api.ts';
import {BuildLog} from './build-log.ts';

// Such a long log takes several seconds to build in CI
it('still asks whether to stop once the log is too long for the API', {
  timeout: 30_000,
}, async () => {
  const api = new MacApi('http://localhost', new AbortController().signal);
  const parts: BuildLogPart[] = [];
  let cancelled = false;
  vi.spyOn(api, 'sendLog').mockImplementation(async (_id, part) => {
    parts.push(BuildLogPartSchema.parse(part));
    return {cancelled};
  });
  const buildLog = new BuildLog(api, 'build');
  const chunk = 'x'.repeat(2 ** 26);
  for (let length = 0; length <= MAX_BUILD_LOG_OFFSET + MAX_BUILD_LOG_PART_LENGTH; ) {
    buildLog.append(chunk);
    length += chunk.length;
  }

  expect(await buildLog.send()).toBe(false);
  buildLog.append('more');
  cancelled = true;
  expect(await buildLog.send()).toBe(true);

  const empty = {offset: MAX_BUILD_LOG_OFFSET, text: ''};
  expect(parts).toEqual([empty, empty]);
});
