/** The part of an event that tells who caused it. */
export interface EventActor {
  /** The login or name, such as GitHub's `sender.login`. */
  login?: string;
  email?: string;
  /** The ID of the GitHub App that the actor used, if they used one. */
  githubAppId?: string;
}

/** The names under which Sofa and its workspaces act in other services. */
export interface SelfIdentity {
  /** The ID of Sofa's GitHub App, or null without one. */
  githubAppId: string | null;
  /** The name of that app in its URL, from which GitHub makes the login of its bot. */
  githubAppSlug: string | null;
  /** The logins and emails of other accounts that act for Sofa, in lowercase. */
  actors: ReadonlySet<string>;
}

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;

/**
 * Returns the identity that `SOFA_GITHUB_APP_ID`, `SOFA_GITHUB_APP_SLUG` and `SOFA_SELF_ACTORS`, a list
 * with commas, describe.
 *
 * @throws {Error} If the slug is not valid.
 */
export function parseSelfIdentity(env: NodeJS.ProcessEnv): SelfIdentity {
  const slug = env.SOFA_GITHUB_APP_SLUG || null;
  if (slug !== null && !SLUG_PATTERN.test(slug)) {
    throw new Error(
      `Invalid SOFA_GITHUB_APP_SLUG "${slug}": it must be the name in the URL of the GitHub App`,
    );
  }
  const actors = (env.SOFA_SELF_ACTORS ?? '')
    .split(',')
    .map(actor => actor.trim().toLowerCase())
    .filter(actor => actor !== '');
  return {
    githubAppId: env.SOFA_GITHUB_APP_ID || null,
    githubAppSlug: slug,
    actors: new Set(actors),
  };
}

/** Returns whether Sofa itself caused an event. If its workspaces got these, they could wake each other forever. */
export function isSelf(
  {login, email, githubAppId}: EventActor,
  {githubAppId: ownAppId, githubAppSlug, actors}: SelfIdentity,
): boolean {
  if (githubAppId !== undefined && githubAppId === ownAppId) {
    return true;
  }
  const names = [login, email].flatMap(name => (name === undefined ? [] : [name.toLowerCase()]));
  if (names.some(name => actors.has(name))) {
    return true;
  }
  if (githubAppSlug === null) {
    return false;
  }
  const botLogin = `${githubAppSlug.toLowerCase()}[bot]`;
  // GitHub puts the ID of the bot before its login
  const botEmail = new RegExp(`^\\d+\\+${RegExp.escape(botLogin)}@users\\.noreply\\.github\\.com$`);
  return names.some(name => name === botLogin || botEmail.test(name));
}
