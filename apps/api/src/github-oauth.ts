import {createHash, randomBytes} from 'node:crypto';
import {accessTokenExpiry} from '@sofa/contract/oauth';
import {z} from 'zod';
import {
  type GitHubAnswer,
  GitHubApiError,
  type GitHubClient,
  requestAsClient,
  requestGitHub,
} from './github-request.ts';
import {
  type Account,
  LoginRefusedError,
  type LoginSecrets,
  type LoginService,
  LoginUnavailableError,
  type RenewableSecrets,
  type SignIn,
} from './user-logins.ts';

/** The name of GitHub among the services that users sign in to. */
export const GITHUB_SERVICE = 'github';

const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const TOKEN_TIMEOUT_MS = 15_000;

const TokensSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
});
const RefusalSchema = z.object({error: z.string()});

const AccountSchema = z.object({
  id: z.number().int().positive(),
  // It becomes a part of the address of commits
  login: z.string().regex(/^[\w-]+$/),
});

/** The login of users to GitHub, through the OAuth client of Sofa's GitHub App. */
export class GitHubOAuth implements LoginService {
  readonly key = GITHUB_SERVICE;
  readonly refreshLeadMs = 10 * 60_000;
  private readonly client: GitHubClient;

  constructor(client: GitHubClient) {
    this.client = client;
  }

  startSignIn(redirectUri: string, state: string): Promise<SignIn> {
    const verifier = randomBytes(32).toString('base64url');
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({
      client_id: this.client.id,
      redirect_uri: redirectUri,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    return Promise.resolve({
      url: url.href,
      finish: async answer => {
        const secrets = await this.requestTokens({
          code: readCode(answer),
          redirect_uri: redirectUri,
          code_verifier: verifier,
        });
        return {secrets, account: await fetchAccount(secrets.accessToken)};
      },
    });
  }

  refresh({refreshToken}: RenewableSecrets): Promise<LoginSecrets> {
    return this.requestTokens({grant_type: 'refresh_token', refresh_token: refreshToken});
  }

  /** Ends all tokens that the user gave the app, also those for some repos. */
  async end(secrets: LoginSecrets): Promise<void> {
    const {refreshToken, expiresAt} = secrets;
    let {accessToken} = secrets;
    // GitHub only takes a token that still works
    if (expiresAt !== null && Date.parse(expiresAt) <= Date.now()) {
      if (refreshToken === null) {
        throw new LoginRefusedError('The access token ended, and there is no refresh token');
      }
      ({accessToken} = await this.refresh({...secrets, refreshToken}));
    }
    const {status} = await toUnavailable(
      requestAsClient(this.client, 'DELETE', 'grant', {access_token: accessToken}),
    );
    if (status !== 204) {
      throw new LoginUnavailableError(`GitHub answered HTTP ${status}`);
    }
  }

  /** Asks for the tokens that these parameters give a right to. */
  private async requestTokens(params: Record<string, string>): Promise<LoginSecrets> {
    const answer = await toUnavailable(
      requestGitHub(TOKEN_URL, {
        method: 'POST',
        body: new URLSearchParams({
          client_id: this.client.id,
          client_secret: this.client.secret,
          ...params,
        }),
        timeoutMs: TOKEN_TIMEOUT_MS,
      }),
    );
    // GitHub refuses with HTTP 200
    const refusal = RefusalSchema.safeParse(answer.body).data;
    if (refusal && answer.status < 500) {
      throw new LoginRefusedError(`GitHub refused the tokens: ${describeCode(refusal.error)}`);
    }
    const tokens = parseAnswer(TokensSchema, answer);
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: accessTokenExpiry(tokens.expires_in).toISOString(),
      serviceData: null,
    };
  }
}

/** Returns the code in what GitHub added to the callback address. */
function readCode(answer: URLSearchParams): string {
  const error = answer.get('error');
  if (error !== null) {
    throw new LoginRefusedError(`GitHub refused the sign-in: ${describeCode(error)}`);
  }
  const code = answer.get('code');
  if (!code) {
    throw new LoginRefusedError('GitHub gave no code');
  }
  return code;
}

/** Returns the code of an error, only if it cannot be a part of a token. */
function describeCode(code: string): string {
  return /^[a-z_]{1,40}$/.test(code) ? code : 'unknown';
}

/** Returns the account that an access token belongs to. */
async function fetchAccount(accessToken: string): Promise<Account> {
  const answer = await toUnavailable(
    requestGitHub('https://api.github.com/user', {
      method: 'GET',
      headers: {authorization: `Bearer ${accessToken}`},
    }),
  );
  const {id, login} = parseAnswer(AccountSchema, answer);
  return {id: `${id}`, name: login};
}

/** Returns an answer of GitHub, or throws the error that `LoginService` has for a missing one. */
async function toUnavailable(answer: Promise<GitHubAnswer>): Promise<GitHubAnswer> {
  try {
    return await answer;
  } catch (error) {
    throw error instanceof GitHubApiError ? new LoginUnavailableError(error.message) : error;
  }
}

/** Returns the body of a successful answer. The error for another one has nothing of its body. */
function parseAnswer<Schema extends z.ZodType>(
  schema: Schema,
  {status, body}: GitHubAnswer,
): z.infer<Schema> {
  const result = schema.safeParse(body);
  if (status !== 200 || !result.success) {
    throw new LoginUnavailableError(`GitHub answered HTTP ${status}, without what Sofa needs`);
  }
  return result.data;
}
