import {describe, expect, it} from 'vitest';
import {validationDetails} from './error.ts';
import {fitsResources, type Resources, ResourcesConfigSchema} from './resources.ts';

interface Changes {
  requests?: object;
  limits?: object;
  storage?: unknown;
}

/** Returns valid resources, except for these changes. */
function resources({requests = {}, limits = {}, storage = '5Gi'}: Changes = {}) {
  return {
    requests: {cpu: '100m', memory: '128Mi', ...requests},
    limits: {memory: '1Gi', ...limits},
    storage,
  };
}

/** Returns the paths of the invalid fields. */
function invalidPaths(value: unknown): string[] {
  const {error} = ResourcesConfigSchema.safeParse(value);
  return error ? validationDetails(error).map(({path}) => path) : [];
}

it('has no limit of CPU by default', () => {
  expect(ResourcesConfigSchema.parse(resources())).toEqual({
    requests: {cpu: '100m', memory: '128Mi'},
    limits: {cpu: null, memory: '1Gi'},
    storage: '5Gi',
  });
});

it('stores a number of cores as text', () => {
  const {requests, limits} = ResourcesConfigSchema.parse(
    resources({requests: {cpu: 0.5}, limits: {cpu: 4}}),
  );

  expect([requests.cpu, limits.cpu]).toEqual(['0.5', '4']);
});

describe('quantities', () => {
  it.each(['1m', '250m', '1500m', '4', '0.5', '0.001', '1.250', 4, 0.5])(
    'accept the CPU %j',
    cpu => {
      expect(invalidPaths(resources({requests: {cpu}}))).toEqual([]);
    },
  );

  it.each([
    ...[
      '',
      '0',
      '0m',
      '0.000',
      '-1',
      '+1',
      '0.0001',
      '0.5m',
      '.5',
      '1.',
      '1e3',
      '1 ',
      '4\n',
      '4 cores',
      '1k',
    ],
    ...[0, -1, 0.0001, 1e21, Number.NaN, null, true, undefined],
  ])('refuse the CPU %j', cpu => {
    expect(invalidPaths(resources({requests: {cpu}}))).toEqual(['requests.cpu']);
  });

  it.each(['1Mi', '512Mi', '3Gi', '1Ti'])('accept the storage %j', storage => {
    expect(invalidPaths(resources({storage}))).toEqual([]);
  });

  it.each([
    ...[
      '',
      '0',
      '0Gi',
      '400m',
      '8GB',
      '8G',
      '8gi',
      '1.5Gi',
      '-1Gi',
      '1024',
      '1Ki',
      '1 Gi',
      '1Gi\n',
    ],
    ...[8, null],
  ])('refuse the memory and storage %j', quantity => {
    const value = resources({requests: {memory: quantity}, storage: quantity});

    expect(invalidPaths(value)).toEqual(['requests.memory', 'storage']);
  });
});

it('only needs no limit of CPU', () => {
  expect(invalidPaths({requests: {}, limits: {}})).toEqual([
    'requests.cpu',
    'requests.memory',
    'limits.memory',
    'storage',
  ]);
  expect(invalidPaths({})).toEqual(['requests', 'limits', 'storage']);
});

it('refuses unknown fields, at any depth', () => {
  const value = {...resources({requests: {disk: '1Gi'}}), size: 'small'};

  expect(invalidPaths(value).toSorted()).toEqual(['requests.disk', 'size']);
});

describe('a request', () => {
  it.each([
    ['cpu', '0.14', '140m'],
    ['cpu', '2', '2000m'],
    ['cpu', '1.1', '1100m'],
    ['memory', '1Gi', '1024Mi'],
    ['memory', '1024Gi', '1Ti'],
    ['memory', '512Mi', '1Gi'],
  ])('of %s can be %s with a limit of %s', (resource, request, limit) => {
    const value = resources({requests: {[resource]: request}, limits: {[resource]: limit}});

    expect(invalidPaths(value)).toEqual([]);
  });

  it.each([
    ['cpu', '2', '1500m'],
    ['cpu', '141m', '0.14'],
    ['memory', '1Gi', '512Mi'],
    // Equal as floating-point numbers
    ['memory', '9007199254740993Mi', '9007199254740992Mi'],
  ])('of %s cannot be %s with a limit of %s', (resource, request, limit) => {
    const value = resources({requests: {[resource]: request}, limits: {[resource]: limit}});

    expect(invalidPaths(value)).toEqual([`requests.${resource}`]);
  });

  it.each([
    ['1x', '1GB'],
    ['0', '0Gi'],
    ['0m', '0Mi'],
  ])('is not compared with the invalid limits %s and %s', (cpu, memory) => {
    expect(invalidPaths(resources({limits: {cpu, memory}}))).toEqual([
      'limits.cpu',
      'limits.memory',
    ]);
  });
});

describe('fitsResources', () => {
  const available: Resources = {
    requests: {cpu: '100m', memory: '128Mi'},
    limits: {cpu: null, memory: '1Gi'},
    storage: '5Gi',
  };

  it.each([
    ['1Gi', '5Gi', true],
    ['1024Mi', '5120Mi', true],
    ['1Mi', '1Mi', true],
    ['1025Mi', '5Gi', false],
    ['1Gi', '1Ti', false],
  ])('compares the memory %s and the disk %s in bytes', (memory, storage, fits) => {
    // Neither the requests nor the CPU matter
    const needed = {requests: {cpu: '4', memory}, limits: {cpu: '8', memory}, storage};

    expect(fitsResources(needed, available)).toBe(fits);
  });

  it.each([
    {...available, storage: '5GB'},
    {...available, limits: {cpu: null, memory: 'lots'}},
  ])('never fits an invalid quantity, on either side: %j', invalid => {
    expect(fitsResources(invalid, available)).toBe(false);
    expect(fitsResources(available, invalid)).toBe(false);
  });
});
