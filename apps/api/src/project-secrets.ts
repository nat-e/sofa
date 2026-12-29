import {SqlQueryError} from '@prisma/orm-family-sql/errors';
import type {ProjectSecret} from '@sofa/contract';
import {z} from 'zod';
import {type Database, FOREIGN_KEY_VIOLATION} from './database.ts';
import {DecryptionError, decrypt, encrypt} from './encryption.ts';

/** An error thrown when the value of a stored secret cannot be decrypted. Its message has the name. */
export class SecretUnreadableError extends Error {
  override readonly name = 'SecretUnreadableError';
}

/**
 * Returns the secrets of the project with this ID, by name and without their values.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function listSecrets(database: Database, projectId: string): Promise<ProjectSecret[]> {
  const rows = await database.run(async client =>
    client.orm.public.ProjectSecret.where({projectId})
      .select('name', 'updatedAt')
      .orderBy(secret => secret.name.asc())
      .all(),
  );
  return rows.map(row => toSecret(row));
}

/**
 * Stores a secret of the project with this ID, in place of an earlier one with the same name. Returns
 * null if the project was deleted meanwhile.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function setSecret(
  database: Database,
  encryptionKey: Buffer,
  projectId: string,
  name: string,
  value: string,
): Promise<ProjectSecret | null> {
  const encryptedValue = encrypt(encryptionKey, rowName(projectId, name), value);
  try {
    const row = await database.run(async client =>
      client.orm.public.ProjectSecret.select('name', 'updatedAt').upsert({
        create: {projectId, name, encryptedValue},
        update: {encryptedValue},
        conflictOn: ['projectId', 'name'],
      }),
    );
    return toSecret(row);
  } catch (error) {
    if (SqlQueryError.is(error) && error.sqlState === FOREIGN_KEY_VIOLATION) {
      return null;
    }
    throw error;
  }
}

/**
 * Deletes a secret of the project with this ID. Returns it, or null if there is none with this name.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function removeSecret(
  database: Database,
  projectId: string,
  name: string,
): Promise<ProjectSecret | null> {
  const row = await database.run(client =>
    client.orm.public.ProjectSecret.where({projectId, name})
      .select('name', 'updatedAt')
      .deleteFirst(),
  );
  return row && toSecret(row);
}

/**
 * Returns the values of the secrets of the project with this ID, by name. Only its pods may get them.
 *
 * @throws {SecretUnreadableError}
 * @throws {DatabaseUnavailableError}
 */
export async function readSecrets(
  database: Database,
  encryptionKey: Buffer,
  projectId: string,
): Promise<Record<string, string>> {
  const rows = await database.run(async client =>
    client.orm.public.ProjectSecret.where({projectId}).select('name', 'encryptedValue').all(),
  );
  const entries = rows.map(({name, encryptedValue}) => {
    try {
      return [name, decrypt(encryptionKey, rowName(projectId, name), encryptedValue, z.string())];
    } catch (error) {
      if (error instanceof DecryptionError) {
        throw new SecretUnreadableError(`The secret ${name} cannot be decrypted`, {cause: error});
      }
      throw error;
    }
  });
  return Object.fromEntries(entries);
}

/** Returns the name that ties a value to its secret. */
function rowName(projectId: string, name: string): string {
  return `project-secret:v1:${projectId}:${name}`;
}

/** Returns a secret as the API shows it. */
function toSecret({name, updatedAt}: {name: string; updatedAt: Date}): ProjectSecret {
  return {name, updatedAt: updatedAt.toISOString()};
}
