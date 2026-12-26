import {describe, expect, it} from 'vitest';
import {
  CreateScheduleRequestSchema,
  CronExpressionSchema,
  type Schedule,
  ScheduleListResponseSchema,
  ScheduleSchema,
  TimeZoneSchema,
  UpdateScheduleRequestSchema,
} from './index.ts';

describe('CronExpressionSchema', () => {
  it.each([
    '* * * * *',
    '0 9 * * 1-5',
    '*/15 0-6/2 1,15 */3 0,7',
    '05 09 * * *',
    '0,30-40/5,59 23 31 12 *',
    // Only in leap years
    '0 0 29 2 *',
    '0 0 31 2,3 *',
    // Every Monday of February too
    '0 0 30 2 1',
  ])('accepts %s', cron => {
    expect(CronExpressionSchema.parse(cron)).toBe(cron);
  });

  it('leaves single spaces between the fields', () => {
    expect(CronExpressionSchema.parse(' 0\t9  * * *\n')).toBe('0 9 * * *');
  });

  it.each([
    '',
    '* * * *',
    '0 0 9 * * *',
    '@reboot',
    '@daily',
    '0 9 * * MON',
    '0 9 * JAN *',
    '0 9 L * *',
    '0 9 ? * *',
    '0 9 * * 1#2',
    '0 9 15W * *',
    'H 9 * * *',
    '60 * * * *',
    '* 24 * * *',
    '* * 0 * *',
    '* * 32 * *',
    '* * * 0 *',
    '* * * 13 *',
    '* * * * 8',
    '5-1 * * * *',
    '*/0 * * * *',
    '*/60 * * * *',
    '5/10 * * * *',
    '-5 * * * *',
    '1,,2 * * * *',
    '1, * * * *',
    '1.5 * * * *',
    '*/5/5 * * * *',
    '0 0 30 2 *',
    '0 0 31 2 *',
    '0 0 31 4,6,9,11 *',
    'FREQ=DAILY;BYHOUR=9',
  ])('rejects %j', cron => {
    expect(CronExpressionSchema.safeParse(cron).success).toBe(false);
  });

  it('names the field that is wrong', () => {
    expect(CronExpressionSchema.safeParse('0 25 * * *').error?.issues[0]?.message).toContain(
      'Invalid hour "25"',
    );
  });
});

describe('TimeZoneSchema', () => {
  it.each(['UTC', 'Europe/Paris', 'America/Argentina/Buenos_Aires'])('accepts %s', timeZone => {
    expect(TimeZoneSchema.parse(timeZone)).toBe(timeZone);
  });

  it.each(['', 'Mars/Olympus', '+01:00', '-0500', ' UTC', 'a'.repeat(65)])('rejects %j', zone => {
    expect(TimeZoneSchema.safeParse(zone).success).toBe(false);
  });
});

describe('CreateScheduleRequestSchema', () => {
  const request = {project: 'media', name: 'stuck-downloads', cron: '0 9 * * *', prompt: 'Look'};

  it('is in UTC by default', () => {
    expect(CreateScheduleRequestSchema.parse(request)).toEqual({...request, timeZone: 'UTC'});
  });

  it.each([
    {project: 'Media'},
    {name: ''},
    {name: 'Stuck'},
    {name: '-stuck'},
    {name: 'a'.repeat(64)},
    {cron: 'daily'},
    {timeZone: 'Mars/Olympus'},
    {prompt: ' \n'},
    {prompt: 'a\0b'},
    {prompt: 'a'.repeat(32_769)},
    {paused: true},
  ])('rejects %j', fields => {
    expect(CreateScheduleRequestSchema.safeParse({...request, ...fields}).success).toBe(false);
  });
});

describe('UpdateScheduleRequestSchema', () => {
  it.each([{name: 'later'}, {cron: '0 10 * * *'}, {timeZone: 'Europe/Paris'}, {prompt: 'Look'}])(
    'accepts only %j, without defaults',
    changes => {
      expect(UpdateScheduleRequestSchema.parse(changes)).toEqual(changes);
    },
  );

  it.each([{}, {name: undefined}, {project: 'life'}, {paused: false}, {cron: 'daily'}])(
    'rejects %j',
    changes => {
      expect(UpdateScheduleRequestSchema.safeParse(changes).success).toBe(false);
    },
  );
});

describe('ScheduleSchema', () => {
  const schedule: Schedule = {
    id: '0197f3a0-0000-7000-8000-000000000000',
    project: 'media',
    name: 'stuck-downloads',
    cron: '0 9 * * *',
    timeZone: 'Europe/Paris',
    prompt: 'Look for stuck downloads',
    paused: false,
    failuresInARow: 0,
    lastRunAt: null,
    createdAt: '2026-12-25T10:00:00.000Z',
    updatedAt: '2026-12-25T10:00:00.000Z',
  };

  it('drops unknown fields, so older CLIs accept newer responses', () => {
    const schedules = [{...schedule, addedLater: true}];

    expect(ScheduleListResponseSchema.parse({schedules})).toEqual({schedules: [schedule]});
  });

  it.each(Object.keys(schedule))('requires %s', field => {
    expect(ScheduleSchema.safeParse({...schedule, [field]: undefined}).success).toBe(false);
  });
});
