import {expect, it} from 'vitest';
import {databaseUrl, optionalDatabaseUrl} from './db-url.ts';

const PG_ENV = {
  PGHOST: 'postgres-rw.kflix',
  PGPORT: '5432',
  PGDATABASE: 'sofa',
  PGUSER: 'sofa',
  PGPASSWORD: 'p@ss/w:rd?#%',
};

it('prefers DATABASE_URL', () => {
  const url = 'postgres://localhost/sofa';

  expect(databaseUrl({...PG_ENV, DATABASE_URL: url})).toBe(url);
});

it('builds the URL from the PG variables, whatever the password contains', () => {
  const url = new URL(databaseUrl(PG_ENV));

  expect(url.host).toBe('postgres-rw.kflix:5432');
  expect(url.pathname).toBe('/sofa');
  expect(decodeURIComponent(url.password)).toBe(PG_ENV.PGPASSWORD);
});

it('names the missing variable', () => {
  expect(() => databaseUrl({...PG_ENV, PGPASSWORD: undefined})).toThrow('PGPASSWORD is missing');
});

it('has no optional URL when no variable is set', () => {
  expect(optionalDatabaseUrl({})).toBeUndefined();
});

it('builds the optional URL when the variables are set', () => {
  expect(optionalDatabaseUrl(PG_ENV)).toBe(databaseUrl(PG_ENV));
});

it('rejects an optional URL with only some of the PG variables', () => {
  expect(() => optionalDatabaseUrl({PGHOST: 'localhost'})).toThrow('is missing');
});
