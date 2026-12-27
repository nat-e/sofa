import {expect, it} from 'vitest';
import {RefusedError} from './api.ts';
import {describeError} from './log.ts';

it('describes an error without its text', () => {
  const cause = Object.assign(new Error('secret'), {code: 'ECONNREFUSED'});

  expect(describeError(new TypeError('secret', {cause}))).toEqual({
    errorName: 'TypeError',
    errorCode: 'ECONNREFUSED',
  });
  expect(describeError(Object.assign(new Error('secret'), {code: 1}))).toEqual({
    errorName: 'Error',
    errorCode: 1,
  });
  expect(describeError(new RefusedError(404))).toEqual({errorName: 'RefusedError', status: 404});
  expect(describeError('secret')).toEqual({errorName: 'unknown'});
});
