import {z} from 'zod';
import {BuildCommandSchema, BuildIdSchema, PhonePlatformSchema, RepoPathSchema} from './build.ts';
import {isAllowedPreviewPort, RepoNameSchema, TextSchema, WORKSPACE_SSH_PORT} from './project.ts';
import type {ToolDefinition} from './workspace-tools.ts';

/** The slug of the custom provider in Metorial that has `PHONE_TOOLS`. */
export const PHONE_TOOLS_PROVIDER = 'sofa-phones';

/** The most ports of a workspace that a phone reaches. Simlock allows no more. */
const MAX_PHONE_PORTS = 8;

const ScrollDirectionSchema = z.enum(['up', 'down', 'left', 'right']);
/** A direction to scroll in: `down` shows what is below. */
export type ScrollDirection = z.infer<typeof ScrollDirectionSchema>;

/** The fields that name one of a workspace's phones. */
const PHONE_INPUT_FIELDS = {
  platform: PhonePlatformSchema.describe('Which of your phones: `ios` for an iPhone'),
  real: z
    .boolean()
    .default(false)
    .describe('Set true for the real Android phone (Galaxy S22) instead of the emulator'),
};

/** The arguments of the `refine` that refuses a real iPhone, for each input with these fields. */
const REAL_ANDROID_ONLY = {
  // Not their own types, which TypeScript cannot tell in `phoneInput`
  check: ({platform, real}: {platform?: unknown; real?: unknown}) =>
    platform === 'android' || real !== true,
  options: {path: ['real'], error: 'Only Android has a real phone'},
};

/**
 * Returns the input of a tool for one phone, with the other fields of the tool. Never spread the `shape` of
 * the result into another schema, which would drop the refusal of a real iPhone.
 */
function phoneInput<Extra extends z.ZodRawShape>(extra: Extra) {
  return z
    .strictObject({...PHONE_INPUT_FIELDS, ...extra})
    .refine(REAL_ANDROID_ONLY.check, REAL_ANDROID_ONLY.options);
}

const ElementSchema = z
  .string()
  .regex(/^@e\d{1,6}$/, 'Must be the reference of an element, such as @e7')
  .describe('The reference of an element in the latest answer about this phone, such as @e7');

const PortSchema = z
  .int()
  .refine(
    port => isAllowedPreviewPort(port),
    `Must be a port from 1024 to 65535, except for ${WORKSPACE_SSH_PORT}, which SSH uses`,
  );

const AppSchema = z
  .string()
  // Never an option of the commands that start it
  .regex(/^[A-Za-z0-9][\w. -]{0,199}$/, 'Must be the bundle ID or package of an app');

const LinkSchema = z
  .string()
  .max(4_096)
  .regex(/^(?!file:)[a-z][a-z0-9+.-]*:[^\s\p{Cc}]+$/iu, 'Must be a link, such as myapp://settings');

/**
 * The tools that build mobile apps and test them on phones that a Mac lends. A workspace only ever sees
 * its own phones and the builds of its project, and never learns which Mac has them.
 */
export const PHONE_TOOLS = {
  phoneBorrow: {
    name: 'phone_borrow',
    description:
      'Borrow a clean iPhone or Android phone to test an app. If none is free, it says your place in ' +
      'line: a message then tells you when the phone is ready, so do not keep asking. Asking again ' +
      'keeps your place, and can change the ports. The phone is taken back after 5 minutes without a ' +
      'call, or after 30 if others wait. Return it once you are done. With `real`, it is a real ' +
      'Android phone, which needs a build made with `real` too, for arm64. You can have it and the ' +
      'emulator at the same time.',
    input: phoneInput({
      full: z
        .boolean()
        .optional()
        .describe(
          'For an iPhone that also has push notifications, universal links, Siri and StoreKit. It ' +
            'starts more slowly',
        ),
      ports: z
        .array(PortSchema)
        .max(MAX_PHONE_PORTS)
        .refine(ports => new Set(ports).size === ports.length, 'Must name each port once')
        .optional()
        .describe(
          'The ports of this workspace that the phone reaches as `localhost:<port>`, such as those ' +
            "of the app's dev server and its backend. What listens there must accept connections " +
            'from other hosts, on 0.0.0.0',
        ),
    }).refine(({platform, full}) => platform === 'ios' || full !== true, {
      path: ['full'],
      error: 'Only an iPhone can be full',
    }),
  },
  phoneReturn: {
    name: 'phone_return',
    description:
      'Give a borrowed phone back, or leave the line for one. A simulated phone is deleted; on a real ' +
      'phone, apps installed during the loan are uninstalled.',
    input: phoneInput({}),
  },
  phoneInstall: {
    name: 'phone_install',
    description: 'Install a build that `app_build` has finished on a borrowed phone.',
    input: phoneInput({
      build: BuildIdSchema.describe('The ID of the build'),
    }),
  },
  phoneOpen: {
    name: 'phone_open',
    description:
      'Start an app on a borrowed phone, or open a link, and return the screen as it is then.',
    input: phoneInput({
      app: AppSchema.optional().describe(
        'The bundle ID or package of the app. With a link, the app to open it in',
      ),
      url: LinkSchema.optional().describe('A link, such as one into the app'),
      restart: z.boolean().default(false).describe('Whether to stop the app first if it runs'),
    })
      .refine(
        ({app, url}) => app !== undefined || url !== undefined,
        'Must have an app, a link or both',
      )
      .refine(({app, restart}) => app !== undefined || !restart, {
        path: ['restart'],
        error: 'Must name the app to restart',
      }),
  },
  phoneLook: {
    name: 'phone_look',
    description:
      'Return what is on the screen of a borrowed phone: its elements, each with a reference such as ' +
      '@e7 for the other tools. References only work until the next action.',
    input: phoneInput({
      waitFor: TextSchema.min(1)
        .max(500)
        .optional()
        .describe('A text to wait for, for up to 20 seconds'),
      picture: z.boolean().default(false).describe('Whether to add a picture of the screen'),
    }),
  },
  phoneTap: {
    name: 'phone_tap',
    description: 'Tap an element on a borrowed phone, and return what changed on the screen.',
    input: phoneInput({element: ElementSchema}),
  },
  phoneType: {
    name: 'phone_type',
    description:
      'Type into a field on a borrowed phone, and return what changed on the screen. Without an ' +
      'element, it types into the field that has the focus.',
    input: phoneInput({
      text: TextSchema.min(1).max(4_000),
      element: ElementSchema.optional(),
      clear: z.boolean().default(false).describe('Whether to empty the field first'),
      submit: z.boolean().default(false).describe('Whether to press Return at the end'),
    }).refine(({element, clear}) => element !== undefined || !clear, {
      path: ['clear'],
      error: 'Must name the element to empty',
    }),
  },
  phoneScroll: {
    name: 'phone_scroll',
    description: 'Scroll on a borrowed phone, and return what changed on the screen.',
    input: phoneInput({
      direction: ScrollDirectionSchema.describe(
        'Where to look for more: `down` shows what is below',
      ),
      element: ElementSchema.optional().describe(
        'The list to scroll, if there are several, by its reference in the latest answer',
      ),
    }),
  },
  phoneBack: {
    name: 'phone_back',
    description:
      'Go back to the previous screen of the app on a borrowed phone, and return what changed.',
    input: phoneInput({}),
  },
  phoneLogs: {
    name: 'phone_logs',
    description:
      'Return what the app on a borrowed phone logged since the last call, and its crashes.',
    input: phoneInput({}),
  },
  appBuild: {
    name: 'app_build',
    description:
      'Build an app on a Mac from the files of a repo of this workspace, uncommitted changes included, ' +
      'but not what Git ignores. Returns the ID of the build. It can take many minutes: a message then ' +
      'tells you when it ends, so do not keep asking. The Mac keeps what Git ignores between the builds ' +
      'of this workspace, so that the next one only compiles what changed. Without a label, the build ' +
      'stops when this workspace does.',
    input: z
      .strictObject({
        platform: PhonePlatformSchema,
        real: z
          .boolean()
          .default(false)
          .describe(
            'Set true to build for the real Android phone (Galaxy S22) instead of the emulator',
          ),
        command: BuildCommandSchema.describe(
          'The bash command that builds the app, dependencies included. It must build for a simulator, ' +
            'an emulator, or a real phone with the processor SOFA_BUILD_CPU, which is x86_64 or arm64',
        ),
        output: RepoPathSchema.describe(
          'Where the command leaves the app, from `folder`: a path or a pattern such as ' +
            '`build/**/*.app`. The newest match is kept, a .app for `ios` and a .apk for `android`',
        ),
        repo: RepoNameSchema.optional().describe(
          "The name of the repo's folder in this workspace. The first repo by default",
        ),
        folder: RepoPathSchema.optional().describe(
          'The folder in the repo to run the command in. The repo itself by default',
        ),
        label: TextSchema.trim()
          .min(1)
          .max(200)
          .optional()
          .describe(
            'A name for what goes into the app, such as the fingerprint of an Expo project. If this ' +
              'project already has a build with this label, that one is returned. Leave it out to always ' +
              'build',
          ),
      })
      .refine(REAL_ANDROID_ONLY.check, REAL_ANDROID_ONLY.options),
  },
  appBuildStatus: {
    name: 'app_build_status',
    description:
      'Return the state of a build, its place in line, and the end of its log. Waits for up to 20 ' +
      'seconds for it to go on.',
    input: z.strictObject({build: BuildIdSchema.describe('The ID of the build')}),
  },
} as const satisfies Record<string, ToolDefinition>;
