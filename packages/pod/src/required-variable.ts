/**
 * Returns an environment variable.
 *
 * @throws {Error} If it is missing.
 */
export function requiredVariable(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is missing`);
  }
  return value;
}
