import {z} from 'zod';
import {type ValidationDetail, validationDetails} from './error.ts';
import {PrepareStateSchema} from './prepare.ts';
import {ResourcesConfigSchema, ResourcesSchema} from './resources.ts';

const DNS_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DNS_LABEL_PATTERN = new RegExp(`^${DNS_LABEL}$`);
const DNS_SUBDOMAIN_PATTERN = new RegExp(`^${DNS_LABEL}(?:\\.${DNS_LABEL})*$`);

const HOST_LABEL = '[a-zA-Z0-9]+(?:-+[a-zA-Z0-9]+)*';
// Without a dot, a port or `localhost`, the first segment belongs to the image's path
const REGISTRY = `(?:${HOST_LABEL}(?:\\.${HOST_LABEL})+(?::\\d+)?|${HOST_LABEL}:\\d+|localhost)`;
const IMAGE_PATH_SEGMENT = '[a-z0-9]+(?:[._-][a-z0-9]+)*';
const IMAGE_PATTERN = new RegExp(
  `^(?:${REGISTRY}/)?${IMAGE_PATH_SEGMENT}(?:/${IMAGE_PATH_SEGMENT})*` +
    '(?::(?<tag>[A-Za-z0-9_][A-Za-z0-9._-]{0,127}))?(?<digest>@sha256:[a-f0-9]{64})?$',
);

/** The parts of a branch's name that `git check-ref-format` refuses. */
const INVALID_BRANCH_PATTERN =
  /[\p{Cc} ~^:?*[\\]|\.\.|\/\/|@\{|^[-/]|[/.]$|^@$|(?:^|\/)\.|\.lock(?:\/|$)/u;

function isPinnedImage(image: string): boolean {
  const groups = IMAGE_PATTERN.exec(image)?.groups;
  if (!groups) {
    return false;
  }
  const {tag, digest} = groups;
  return tag?.toLowerCase() !== 'latest' && (tag !== undefined || digest !== undefined);
}

/** Returns the URL if it is an `https://` one without credentials, or else null. */
function parsePublicHttpsUrl(value: string): URL | null {
  // The parser would silently drop or replace whitespace, control characters and backslashes
  if (!/^https:\/\/[^\s\p{Cc}\\]+$/u.test(value)) {
    return null;
  }
  const url = URL.parse(value);
  return url && !url.username && !url.password ? url : null;
}

function isRepoUrl(value: string): boolean {
  const url = parsePublicHttpsUrl(value);
  return url !== null && /[^/]/.test(url.pathname) && !value.includes('#');
}

/** Returns whether a path without a leading slash stays inside the folder it starts from. */
export function isInnerPath(path: string): boolean {
  return (
    !/[\p{Cc}\\]/u.test(path) &&
    path.split('/').every(segment => !['', '.', '..'].includes(segment))
  );
}

function isMountPath(path: string): boolean {
  return (
    path.startsWith('/') && isInnerPath(path.slice(1)) && !/^\/(?:proc|sys|dev)(?:\/|$)/.test(path)
  );
}

/** Returns a check that reports each item of a list whose `field` repeats an earlier item's. */
function uniqueBy<Field extends string>(field: Field) {
  return (items: Array<Record<Field, unknown>>, context: z.RefinementCtx): void => {
    const seen = new Set<unknown>();
    for (const [index, item] of items.entries()) {
      const value = item[field];
      if (seen.has(value)) {
        context.addIssue({
          code: 'custom',
          path: [index, field],
          message: `Duplicate ${field} "${value}"`,
        });
      }
      seen.add(value);
    }
  };
}

/** Text without NUL characters, which Postgres cannot store. */
export const TextSchema = z.string().refine(value => !value.includes('\0'), 'Must not contain NUL');

/** A text field that is null when missing. */
const OptionalTextSchema = TextSchema.refine(value => value.trim() !== '', 'Must not be blank')
  .nullable()
  .default(null);

const OptionalToolsUrlSchema = z
  .string()
  .refine(
    value => parsePublicHttpsUrl(value) !== null,
    'Must be an https:// URL without credentials',
  )
  .nullable()
  .default(null);

/** The accesses a project's workspaces can have to a repo. */
export const RepoAccessSchema = z.enum(['read', 'branches', 'direct']);
/**
 * The access to a repo: `read` it, or push to it. `branches` and `direct` have the same rights, as the
 * rules of the repo on GitHub decide which branches can be pushed.
 */
export type RepoAccess = z.infer<typeof RepoAccessSchema>;

/** The name of a project, which never changes. */
export const ProjectNameSchema = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/,
    'Must be 1 to 63 lowercase letters, digits, - or _, and start and end with a letter or digit',
  );

/** The name of a repo in its project, which is that of its folder in a workspace. */
export const RepoNameSchema = z
  .string()
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/,
    'Must be a folder name of 1 to 63 letters, digits, ., - or _, and start with a letter or digit',
  );

const RepoConfigSchema = z.strictObject({
  name: RepoNameSchema,
  url: z
    .string()
    .refine(isRepoUrl, "Must be a repo's https:// URL, without credentials or #fragment"),
  defaultBranch: z
    .string()
    .min(1, 'Must not be empty')
    .max(255, 'Must be at most 255 characters')
    .refine(value => !INVALID_BRANCH_PATTERN.test(value), 'Must be a valid Git branch name')
    .default('main'),
  access: RepoAccessSchema.default('branches'),
});

const MountConfigSchema = z.strictObject({
  path: z
    .string()
    .refine(
      isMountPath,
      'Must be an absolute path without . or .. segments, outside /proc, /sys and /dev',
    ),
  /** The folder in the workspace, or null for an empty one that lasts as long as the pod. */
  folder: z
    .string()
    .refine(isInnerPath, 'Must be a relative path in the workspace, without . or .. segments')
    .nullable()
    .default(null),
});

const ServiceConfigSchema = z.strictObject({
  name: z
    .string()
    .regex(
      DNS_LABEL_PATTERN,
      'Must be 1 to 63 lowercase letters, digits or -, and start and end with a letter or digit',
    )
    .refine(
      name => name !== 'workspace' && !/^(?:sofa|init)-/.test(name),
      'Must not be "workspace", or start with "sofa-" or "init-", which Sofa uses',
    ),
  image: z
    .string()
    .refine(
      isPinnedImage,
      'Must be an image pinned to a tag other than latest, such as postgres:18.3, or to a @sha256: digest',
    ),
  variables: z
    .record(
      z
        .string()
        .regex(
          /^[A-Za-z_][A-Za-z0-9_]*$/,
          'A variable name must only have letters, digits and _, and not start with a digit',
        ),
      TextSchema,
    )
    .default({}),
  mounts: z.array(MountConfigSchema).superRefine(uniqueBy('path')).default([]),
});

/** The port of the SSH server in a workspace's pod. */
export const WORKSPACE_SSH_PORT = 2222;

/**
 * Returns whether a preview can show this port of a workspace: one that its unprivileged user can
 * listen on, except for that of SSH. Projects stored by an older API can have others.
 */
export function isAllowedPreviewPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65_535 && port !== WORKSPACE_SSH_PORT;
}

/** The name of a preview. Leaves room for "-" and a 32-character token in a DNS label. */
export const PreviewNameSchema = z
  .string()
  .regex(
    /^[a-z](?:[a-z0-9-]{0,28}[a-z0-9])?$/,
    'Must be 1 to 30 lowercase letters, digits or -, start with a letter and not end with -',
  );

const PreviewConfigSchema = z.strictObject({
  name: PreviewNameSchema,
  port: z
    .int()
    .refine(
      port => isAllowedPreviewPort(port),
      `Must be a port from 1024 to 65535, except for ${WORKSPACE_SSH_PORT}, which SSH uses`,
    ),
});

/**
 * The description of a project that the user writes, in YAML or JSON. Refuses unknown fields, to
 * catch typos.
 */
export const ProjectConfigSchema = z.strictObject({
  name: ProjectNameSchema,
  resources: ResourcesConfigSchema,
  setupCommand: OptionalTextSchema,
  devCommand: OptionalTextSchema,
  instructions: OptionalTextSchema,
  secretName: z
    .string()
    .max(253, 'Must be at most 253 characters')
    .regex(DNS_SUBDOMAIN_PATTERN, "Must be a Kubernetes secret's name, such as sofa-project-life")
    .nullable()
    .default(null),
  readToolsUrl: OptionalToolsUrlSchema,
  writeToolsUrl: OptionalToolsUrlSchema,
  deskToolsUrl: OptionalToolsUrlSchema,
  maxWorkspaces: z.int32().min(1).nullable().default(null),
  paused: z.boolean().default(false),
  repos: z.array(RepoConfigSchema).superRefine(uniqueBy('name')).default([]),
  services: z.array(ServiceConfigSchema).superRefine(uniqueBy('name')).default([]),
  previews: z
    .array(PreviewConfigSchema)
    .superRefine(uniqueBy('name'))
    .superRefine(uniqueBy('port'))
    .default([]),
});
/** A valid project, with its defaults filled in. The first repo is the start folder. */
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

/** A valid project, or everything wrong with it. */
export type ParseProjectResult =
  {ok: true; config: ProjectConfig} | {ok: false; errors: ValidationDetail[]};

/** Validates what the user wrote to describe a project. */
export function parseProjectConfig(value: unknown): ParseProjectResult {
  const result = ProjectConfigSchema.safeParse(value);
  return result.success
    ? {ok: true, config: result.data}
    : {ok: false, errors: validationDetails(result.error)};
}

/** A preview of a stored project. Its port can be one that `isAllowedPreviewPort` refuses. */
export const PreviewSchema = z.object({name: z.string(), port: z.number()});
/** A port of a project's workspaces to open in a browser. */
export type Preview = z.infer<typeof PreviewSchema>;

/** The body of `GET /v1/projects/:name`, and of a successful `POST` or `PUT`. */
export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  resources: ResourcesSchema,
  setupCommand: z.string().nullable(),
  devCommand: z.string().nullable(),
  instructions: z.string().nullable(),
  secretName: z.string().nullable(),
  readToolsUrl: z.string().nullable(),
  writeToolsUrl: z.string().nullable(),
  /** The endpoint for desks, or null for that of the write tools. */
  deskToolsUrl: z.string().nullable().default(null),
  maxWorkspaces: z.number().nullable(),
  paused: z.boolean(),
  repos: z.array(
    z.object({
      name: z.string(),
      url: z.string(),
      defaultBranch: z.string(),
      access: RepoAccessSchema,
    }),
  ),
  services: z.array(
    z.object({
      name: z.string(),
      image: z.string(),
      variables: z.record(z.string(), z.string()),
      mounts: z.array(z.object({path: z.string(), folder: z.string().nullable()})),
    }),
  ),
  previews: z.array(PreviewSchema),
  preparedAt: z.iso.datetime().nullable(),
  prepareError: z.string().nullable(),
  prepareState: PrepareStateSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
/** A stored project: its config, and what the control plane keeps about it. */
export type Project = z.infer<typeof ProjectSchema>;

/** A project in the body of `GET /v1/projects`. */
export const ProjectSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  resources: ResourcesSchema,
  paused: z.boolean(),
  repoCount: z.number(),
  serviceCount: z.number(),
  previewCount: z.number(),
  preparedAt: z.iso.datetime().nullable(),
  prepareError: z.string().nullable(),
  prepareState: PrepareStateSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
/** A stored project, with counts instead of its repos, services and previews. */
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

/** The body of `GET /v1/projects`. */
export const ProjectListResponseSchema = z.object({
  projects: z.array(ProjectSummarySchema),
});
/** The projects, ordered by name. */
export type ProjectListResponse = z.infer<typeof ProjectListResponseSchema>;
