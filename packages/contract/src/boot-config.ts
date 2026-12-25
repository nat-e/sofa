import {z} from 'zod';
import {RepoAccessSchema} from './project.ts';

/** The value of `SOFA_BOOT_CONFIG`, from which a workspace's pod sets itself up. */
export const BootConfigSchema = z.object({
  /** The repos to check out. The first is the start folder. */
  repos: z.array(
    z.object({
      name: z.string(),
      url: z.string(),
      defaultBranch: z.string(),
      /** The branch to work on, created from the default one if they differ. */
      branch: z.string(),
      access: RepoAccessSchema.default('branches'),
    }),
  ),
  setupCommand: z.string().nullable(),
  devCommand: z.string().nullable(),
  instructions: z.string().nullable(),
  prompt: z.string().nullable(),
});
/** The repos, commands and texts a workspace starts with. */
export type BootConfig = z.infer<typeof BootConfigSchema>;
