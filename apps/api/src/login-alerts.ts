import type {Alerter} from './alerts.ts';
import type {Database} from './database.ts';
import {listServiceNames} from './login-names.ts';

/**
 * The alerts about users who must sign in to a service: one until they have, whether their login ended,
 * their workspaces wait for it, or both. Only remembers them in memory.
 */
export class LoginAlerts {
  private readonly database: Database;
  private readonly alerter: Alerter;
  /** The users who were alerted, with the services. */
  private readonly alerted = new Set<string>();

  constructor(database: Database, alerter: Alerter) {
    this.database = database;
    this.alerter = alerter;
  }

  /**
   * Alerts that a user must sign in to a service, unless it already did or no project has it anymore.
   *
   * @throws {DatabaseUnavailableError}
   */
  async notify(userId: string, service: string): Promise<void> {
    const provider = (await listServiceNames(this.database)).get(service);
    const login = `${userId}:${service}`;
    if (provider !== undefined && !this.alerted.has(login)) {
      this.alerted.add(login);
      this.alerter.notify({kind: 'provider_login', provider});
    }
  }

  /** Makes the next need for a login alert again, as the user has signed in. */
  forget(userId: string, service: string): void {
    this.alerted.delete(`${userId}:${service}`);
  }
}
