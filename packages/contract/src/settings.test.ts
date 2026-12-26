import {describe, expect, it} from 'vitest';
import {
  SettingsSchema,
  type UpdateSettingsRequest,
  UpdateSettingsRequestSchema,
} from './settings.ts';

describe('SettingsSchema', () => {
  it('drops unknown fields, so older CLIs accept newer responses', () => {
    const settings = {paused: true, maxLargeWorkspaces: 2};

    expect(SettingsSchema.parse({...settings, addedLater: 1})).toEqual(settings);
  });

  it.each([{}, {paused: true}, {maxLargeWorkspaces: 4}, {paused: false, maxLargeWorkspaces: 0}])(
    'rejects %j',
    settings => {
      expect(SettingsSchema.safeParse(settings).success).toBe(false);
    },
  );
});

describe('UpdateSettingsRequestSchema', () => {
  it.each<UpdateSettingsRequest>([
    {paused: true},
    {paused: false},
    {maxLargeWorkspaces: 1},
    {paused: true, maxLargeWorkspaces: 2 ** 31 - 1},
  ])('accepts %j', changes => {
    expect(UpdateSettingsRequestSchema.parse(changes)).toEqual(changes);
  });

  it.each([
    {},
    {paused: undefined},
    {paused: 'yes'},
    {maxLargeWorkspaces: 0},
    {maxLargeWorkspaces: 1.5},
    {maxLargeWorkspaces: 2 ** 31},
    {maxLargeWorkspaces: '4'},
    {paused: true, addedLater: 1},
  ])('rejects %j', changes => {
    expect(UpdateSettingsRequestSchema.safeParse(changes).success).toBe(false);
  });
});
