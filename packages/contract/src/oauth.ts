import type {ProviderId} from './provider.ts';

/** The OAuth endpoints that give the tokens of each subscription. */
export const TOKEN_URLS = {
  anthropic: 'https://platform.claude.com/v1/oauth/token',
  openai: 'https://auth.openai.com/api/accounts/oauth/token',
  google: 'https://oauth2.googleapis.com/token',
} as const satisfies Record<ProviderId, string>;

/** The endpoint that gives the tokens of a user of GitHub. */
export const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';

/** The OAuth client of Claude, which Pi uses too. */
export const ANTHROPIC_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

/** The API that the tokens of `openai` are for. */
export const OPENAI_RESOURCE = 'https://api.openai.com/v1';
/** The right to call the API of `openai` with a ChatGPT subscription. */
export const OPENAI_DIRECT_SCOPE = 'chatgpt.tokens.use.direct';

/**
 * The OAuth client of the Antigravity desktop app, as `@cortexkit/antigravity-auth-core` has it. Its
 * secret is public, as with every desktop app.
 */
export const GOOGLE_CLIENT = {
  id: '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com',
  secret: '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',
} as const;

/** The time taken off the life of each access token, in case the clocks differ. */
const EXPIRY_MARGIN_MS = 60_000;

/** Returns when an access token that was just issued for `expiresInSec` seconds expires. */
export function accessTokenExpiry(expiresInSec: number): Date {
  return new Date(Date.now() + expiresInSec * 1000 - EXPIRY_MARGIN_MS);
}
