import {describe, expect, it} from 'vitest';
import {PrepareProjectRequestSchema} from './index.ts';

describe('PrepareProjectRequestSchema', () => {
  it('starts from the previous copy unless told otherwise', () => {
    expect(PrepareProjectRequestSchema.parse({})).toEqual({fresh: false});
    expect(PrepareProjectRequestSchema.parse({fresh: true})).toEqual({fresh: true});
  });

  it.each([{fresh: 'yes'}, {fresh: null}, {frseh: true}, [], null])('refuses %j', body => {
    expect(PrepareProjectRequestSchema.safeParse(body).success).toBe(false);
  });
});
