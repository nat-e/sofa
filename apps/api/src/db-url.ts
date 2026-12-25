const DATABASE_VARIABLES = [
  'DATABASE_URL',
  'PGHOST',
  'PGPORT',
  'PGDATABASE',
  'PGUSER',
  'PGPASSWORD',
];

/** Returns whether `env` sets a variable `databaseUrl` reads, even if others are missing. */
export function hasDatabaseVariables(env: NodeJS.ProcessEnv = process.env): boolean {
  return DATABASE_VARIABLES.some(name => env[name]);
}

/**
 * Returns the Postgres connection string: `DATABASE_URL`, or one built from the `PG*` variables.
 *
 * @throws {Error} If `DATABASE_URL` and one of the `PG*` variables are missing.
 */
export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DATABASE_URL) {
    return env.DATABASE_URL;
  }

  const required = (name: string): string => {
    const value = env[name];
    if (!value) {
      throw new Error(
        `Set DATABASE_URL, or PGHOST, PGPORT, PGDATABASE, PGUSER and PGPASSWORD: ${name} is missing`,
      );
    }
    return value;
  };
  const encoded = (name: string): string => encodeURIComponent(required(name));

  return `postgres://${encoded('PGUSER')}:${encoded('PGPASSWORD')}@${required('PGHOST')}:${required('PGPORT')}/${encoded('PGDATABASE')}`;
}
