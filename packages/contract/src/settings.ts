import {z} from 'zod';
import {type ValidationDetail, validationDetails} from './error.ts';
import {TextSchema} from './project.ts';
import {formatYaml, readYaml} from './yaml.ts';

/** The most bytes of a user's settings, as JSON: they must fit in a variable of a pod with the defaults. */
const MAX_SETTINGS_BYTES = 60 * 1024;

/** A person who uses Sofa, as Tailscale knows them. */
export const UserSchema = z.object({
  /** Such as an email address, in lowercase. */
  login: z.string(),
  name: z.string(),
});
/** A person who uses Sofa. */
export type User = z.infer<typeof UserSchema>;

const LineSchema = z
  .string()
  .refine(
    value => value.trim() !== '' && !/\p{Cc}/u.test(value),
    'Must be a single line, not blank and without control characters',
  );

const DevToolSchema = LineSchema.max(200).refine(
  value => !value.startsWith('-'),
  'Must be the name of a tool, not an option',
);

/** The settings of Pi, which Sofa does not know. */
const PiSettingsSchema = z
  .record(z.string(), z.json())
  .refine(settings => !hasNul(settings), 'Must not contain NUL')
  .refine(settings => !('packages' in settings), {
    path: ['packages'],
    message: "Cannot be set, as the image decides Pi's packages",
  });

/** The settings of a user, for the workspaces that they start. */
export const UserSettingsSchema = z.strictObject({
  /** The author of the commits. By default, the user, with their account on GitHub if they signed in to it. */
  git: z.strictObject({name: LineSchema.optional(), email: LineSchema.optional()}).optional(),
  /** The tools to install for the terminals, as `mise use` takes them. */
  devTools: z.array(DevToolSchema).max(50).optional(),
  /** The config of zsh, which runs after Sofa's defaults. */
  shell: TextSchema.optional(),
  /** The config of tmux, which loads after Sofa's defaults. */
  tmux: TextSchema.optional(),
  agents: z
    .strictObject({pi: z.strictObject({settings: PiSettingsSchema.optional()}).optional()})
    .optional(),
});
/** The settings of a user, for the workspaces that they start. */
export type UserSettings = z.infer<typeof UserSettingsSchema>;

/** The body of `PUT /v1/settings`, which replaces all the settings of the user. */
export const ReplaceUserSettingsRequestSchema = UserSettingsSchema.refine(
  settings => new TextEncoder().encode(JSON.stringify(settings)).length <= MAX_SETTINGS_BYTES,
  `Must be at most ${MAX_SETTINGS_BYTES / 1024} KiB as JSON`,
);

/** The body of `GET /v1/settings`, and of a successful `PUT`. */
export const UserSettingsResponseSchema = z.object({
  user: UserSchema,
  settings: UserSettingsSchema,
});
/** A user, with the settings that they wrote. */
export type UserSettingsResponse = z.infer<typeof UserSettingsResponseSchema>;

/** Valid settings, or everything wrong with them. */
type ParseSettingsResult =
  {ok: true; settings: UserSettings} | {ok: false; errors: ValidationDetail[]};

/** Reads and validates the YAML of a user's settings. An empty file has none. */
export function parseSettingsYaml(source: string): ParseSettingsResult {
  const yaml = readYaml(source);
  if (!yaml.ok) {
    return yaml;
  }
  const result = ReplaceUserSettingsRequestSchema.safeParse(yaml.value ?? {});
  return result.success
    ? {ok: true, settings: result.data}
    : {ok: false, errors: validationDetails(result.error)};
}

/** Returns the YAML that `parseSettingsYaml` reads back as the same settings. */
export function formatSettingsYaml(settings: UserSettings): string {
  return formatYaml(settings);
}

/** Returns a commented YAML file to start the settings from, which has none as it is. */
export function renderSettingsTemplate(): string {
  return `# Your settings, for the workspaces that you start. Lines that start with # are ignored: remove the #
# to use an example. Workspaces get a change when they next start.
# Never write a secret here: all that runs in your workspaces can read these settings

# The author of your commits. By default, your name in Tailscale, and your address on GitHub or in Tailscale
# git:
#   name: Ada Lovelace
#   email: ada@example.com

# Tools for your terminals, as "mise use" takes them. The agent does not have them
# devTools:
#   - neovim
#   - fzf@0.77.0
#   - github:sharkdp/bat[matching=gnu]

# Added to the config of zsh
# shell: |
#   export EDITOR=nvim

# Added to the config of tmux
# tmux: |
#   set -g status-position top

# The settings.json of Pi, except for its packages
# agents:
#   pi:
#     settings:
#       defaultThinkingLevel: medium
`;
}

/** Returns whether any text of a JSON value has a NUL character, which Postgres cannot store. */
function hasNul(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.includes('\0');
  }
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.entries(value).some(([key, item]) => key.includes('\0') || hasNul(item))
  );
}
