import {z} from 'zod';
import {isInnerPath, RepoNameSchema, TextSchema} from './project.ts';
import {WorkspaceIdSchema} from './workspace.ts';

/** The most bytes of the compressed source of a build. */
export const MAX_BUILD_SOURCE_BYTES = 200 * 1024 * 1024;

/** The most characters of a `BuildLogPart`. */
export const MAX_BUILD_LOG_PART_LENGTH = 65_536;

/** The most characters of the error of a `BuildResult`. */
export const MAX_BUILD_ERROR_LENGTH = 1_000;

/** The highest offset of a `BuildLogPart`, so that Postgres can store where the part ends. */
export const MAX_BUILD_LOG_OFFSET = 2_147_483_647 - MAX_BUILD_LOG_PART_LENGTH;

/** The kinds of phone that a Mac lends. */
export const PhonePlatformSchema = z.enum(['ios', 'android']);
/** The kind of a phone. */
export type PhonePlatform = z.infer<typeof PhonePlatformSchema>;

/** The kinds of processor of a Mac or a phone. */
export const MacCpuSchema = z.enum(['x86_64', 'arm64']);
/** The kind of processor of a Mac or a phone. The builds of an app must match that of the phone. */
export type MacCpu = z.infer<typeof MacCpuSchema>;

/** The ID of a build of an app. */
export const BuildIdSchema = z.uuid('Must be the ID of a build');

/** The bash command that builds an app. */
export const BuildCommandSchema = TextSchema.trim().min(1).max(16_384);

/** A path or a pattern of paths in a repo, for a build. */
export const RepoPathSchema = z
  .string()
  .max(1_024)
  .refine(isInnerPath, 'Must be a relative path in the repo, without . or .. segments');

/** The body of `GET /mac/next`, when there is a build for the Mac. */
export const MacBuildSchema = z.object({
  id: BuildIdSchema,
  /** The workspace whose earlier builds this one can go on from. */
  workspaceId: WorkspaceIdSchema,
  platform: PhonePlatformSchema,
  /** The processor to build for, which can differ from that of the Mac for Android. */
  cpu: MacCpuSchema,
  repo: RepoNameSchema,
  /** The folder of the repo to run the command in, or null for the repo itself. */
  folder: RepoPathSchema.nullable(),
  command: BuildCommandSchema,
  /** The pattern of the path of the app, from that folder. */
  output: RepoPathSchema,
});
/** A build for the Mac to run. */
export type MacBuild = z.infer<typeof MacBuildSchema>;

/** The body of `POST /mac/builds/:id/log`. */
export const BuildLogPartSchema = z.strictObject({
  /** The number of characters of the log before this part, those that were left out included. */
  offset: z.int().nonnegative().max(MAX_BUILD_LOG_OFFSET),
  /** The text logged since. Empty to only ask whether to go on. */
  text: z.string().max(MAX_BUILD_LOG_PART_LENGTH),
});
/** A part of the log of a build that runs. */
export type BuildLogPart = z.infer<typeof BuildLogPartSchema>;

/** The answer to a `BuildLogPart`. */
export const BuildLogAnswerSchema = z.object({
  /** Whether the Mac must stop the build, as nobody needs it anymore. */
  cancelled: z.boolean(),
});
/** The answer to a `BuildLogPart`. */
export type BuildLogAnswer = z.infer<typeof BuildLogAnswerSchema>;

/** The body of `POST /mac/builds/:id/result`. */
export const BuildResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    /** The path of the app on the Mac, which goes into a command there. */
    outputPath: z
      .string()
      .max(1_024)
      .refine(
        path => /^\/[\w./ -]+\.(?:app|apk)$/.test(path) && isInnerPath(path.slice(1)),
        'Must be the absolute path of an app',
      ),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: TextSchema.trim().min(1).max(MAX_BUILD_ERROR_LENGTH),
  }),
]);
/** The end of a build: the path of its app on the Mac, or the reason why there is none. */
export type BuildResult = z.infer<typeof BuildResultSchema>;

/** The body of `GET /mac/keep`. */
export const KeptOnMacSchema = z.object({
  /** The IDs of the workspaces whose source to keep. */
  workspaces: z.array(WorkspaceIdSchema),
  /** The IDs of the builds whose app to keep. */
  builds: z.array(BuildIdSchema),
});
/** The workspaces and builds that the Mac must keep. It deletes the files of all other workspaces and builds. */
export type KeptOnMac = z.infer<typeof KeptOnMacSchema>;
