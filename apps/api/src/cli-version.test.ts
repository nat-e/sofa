import {expect, it} from 'vitest';
import {isSupportedVersion} from './cli-version.ts';

it.each(['1.2.3', '1.2.4', '1.10.0', '2.0.0'])('supports %s when 1.2.3 is required', version => {
  expect(isSupportedVersion(version, '1.2.3')).toBe(true);
});

it.each(['1.2.2', '1.1.9', '0.9.9', '', '1.2', 'v1.2.3', '1.2.3-beta.1', '1.2.3.4'])(
  'rejects "%s" when 1.2.3 is required',
  version => {
    expect(isSupportedVersion(version, '1.2.3')).toBe(false);
  },
);
