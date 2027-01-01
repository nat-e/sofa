import {z} from 'zod';
import {UserSchema, UserSettingsSchema} from './settings.ts';

/** The variables to add to the pod's own for all that runs in it, without those that it already has. */
const EnvironmentSchema = z.record(z.string(), z.string());

const RepoSchema = z.object({name: z.string(), url: z.string(), defaultBranch: z.string()});

/** The body of `GET /internal/config` for a workspace, whose pod sets itself up from it. */
export const WorkspaceConfigSchema = z.object({
  /** The name of the workspace. */
  name: z.string(),
  /** The name of its project. */
  project: z.string(),
  user: UserSchema,
  /** The repos to check out. The first is the start folder. */
  repos: z.array(
    // The branch to work on is created from the default one if they differ
    RepoSchema.extend({branch: z.string()}),
  ),
  setupCommand: z.string().nullable(),
  devCommand: z.string().nullable(),
  instructions: z.string().nullable(),
  /** The settings of its user. */
  settings: UserSettingsSchema,
  environment: EnvironmentSchema,
  /** Whether the project has Metorial, which `sofa-agent` gives access to. */
  hasMetorial: z.boolean(),
  /** The key the gateway connects with. Without one, the pod runs no SSH server. */
  gatewaySshPublicKey: z.string().nullable(),
});
/** All that a workspace starts with. */
export type WorkspaceConfig = z.infer<typeof WorkspaceConfigSchema>;

/** The body of `GET /internal/config` for a prepare, whose pod makes a project's copy from it. */
export const PrepareConfigSchema = z.object({
  /** The repos to check out. The first is the start folder. */
  repos: z.array(RepoSchema),
  setupCommand: z.string().nullable(),
  /** The tools to install for the terminals of all users, as `mise use` takes them. */
  devTools: z.array(z.string()),
  environment: EnvironmentSchema,
});
/** All that a prepared copy is made with. */
export type PrepareConfig = z.infer<typeof PrepareConfigSchema>;
