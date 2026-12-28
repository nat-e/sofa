import {z} from 'zod';

/** The body of a successful request to `/v1/github-login`. */
export const GitHubLoginResponseSchema = z.object({
  /** The client ID of Sofa's GitHub App, which the CLI signs in with. */
  clientId: z.string(),
  /** The login of the user, or null if they have not signed in. */
  login: z
    .object({
      /** The name of the account on GitHub. */
      name: z.string(),
      /** Whether GitHub refuses it, until the user signs in again. */
      needsLogin: z.boolean(),
    })
    .nullable(),
});
/** The login of a user to GitHub, without its tokens. */
export type GitHubLoginResponse = z.infer<typeof GitHubLoginResponseSchema>;

/** The body of `PUT /v1/github-login`. */
export const SaveGitHubLoginRequestSchema = z.strictObject({
  accessToken: z.string().min(1).max(1024),
  refreshToken: z.string().min(1).max(1024),
  /** When the access token expires, with a margin already taken off. */
  expiresAt: z.iso.datetime(),
});
/** The result of a login to GitHub, which only the control plane keeps. */
export type SaveGitHubLoginRequest = z.infer<typeof SaveGitHubLoginRequestSchema>;
