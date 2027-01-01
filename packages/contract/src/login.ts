import {z} from 'zod';
import {UserSchema} from './settings.ts';

/** Something that a user can sign in to with an account of their own, without its tokens. */
export const LoginStatusSchema = z.object({
  /** GitHub, or the Metorial of a project. */
  service: z.enum(['github', 'metorial']),
  /** The project whose Metorial it is, or null for GitHub. */
  project: z.string().nullable(),
  /** The name of the user's account there, or null if it is not known. */
  account: z.string().nullable(),
  status: z.enum([
    'ready',
    // The service refuses the login, until the user signs in again
    'needs_login',
    'not_configured',
  ]),
  /** The page where the user signs in. The CLI opens it, so it can be nothing but a page. */
  loginUrl: z.url({protocol: /^https?$/}),
});
/** The state of a user's own login to GitHub or to the Metorial of a project. */
export type LoginStatus = z.infer<typeof LoginStatusSchema>;

/** The body of `GET /v1/logins`. */
export const LoginListResponseSchema = z.object({
  /** The user who asks, and whose logins these are. */
  user: UserSchema,
  logins: z.array(LoginStatusSchema),
});
/** A user, with all that they can sign in to, also what they have not yet. */
export type LoginListResponse = z.infer<typeof LoginListResponseSchema>;
