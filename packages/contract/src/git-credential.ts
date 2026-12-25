import {z} from 'zod';

/** The body of `POST /internal/git-credential`, which a workspace's pod sends. */
export const GitCredentialRequestSchema = z.strictObject({
  host: z.string().trim().min(1).max(255),
  /** The repo's path on the host. Without it, the credential is for all the project's repos. */
  path: z.string().trim().min(1).max(512).optional(),
});
/** The host, and maybe the repo there, that Git or `gh` needs a credential for. */
export type GitCredentialRequest = z.infer<typeof GitCredentialRequestSchema>;

/** The answer to a `GitCredentialRequest`. */
export const GitCredentialResponseSchema = z.object({
  username: z.string(),
  password: z.string(),
  expiresAt: z.iso.datetime(),
});
/** A short-lived credential for Git over HTTPS, whose password is also a token for GitHub's API. */
export type GitCredentialResponse = z.infer<typeof GitCredentialResponseSchema>;
