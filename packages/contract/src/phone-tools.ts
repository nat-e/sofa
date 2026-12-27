import {z} from 'zod';
import {isAllowedPreviewPort, TextSchema, WORKSPACE_SSH_PORT} from './project.ts';
import type {ToolDefinition} from './workspace-tools.ts';

/** The slug of the custom provider in Metorial that has `PHONE_TOOLS`. */
export const PHONE_TOOLS_PROVIDER = 'sofa-phones';

/** The most ports of a workspace that a phone reaches. Simlock allows no more. */
const MAX_PHONE_PORTS = 8;

const PhonePlatformSchema = z.enum(['ios', 'android']);
/** The kind of a phone. A workspace borrows at most one of each. */
export type PhonePlatform = z.infer<typeof PhonePlatformSchema>;

/** The kind of processor of a Mac, which the builds of an app must match. */
export const MacCpuSchema = z.enum(['x86_64', 'arm64']);
/** The kind of processor of a Mac. */
export type MacCpu = z.infer<typeof MacCpuSchema>;

const ScrollDirectionSchema = z.enum(['up', 'down', 'left', 'right']);
/** A direction to scroll in: `down` shows what is below. */
export type ScrollDirection = z.infer<typeof ScrollDirectionSchema>;

const PhoneInputSchema = z.strictObject({
  platform: PhonePlatformSchema.describe('Which of your phones: `ios` for an iPhone'),
});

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

/** The name of a build, which becomes a part of a path on the Mac. */
const BuildRefSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'Must be the ID of a build, not a path');

const AppSchema = z
  .string()
  // Never an option of the commands that start it
  .regex(/^[A-Za-z0-9][\w. -]{0,199}$/, 'Must be the bundle ID or package of an app');

const LinkSchema = z
  .string()
  .max(4_096)
  .regex(/^(?!file:)[a-z][a-z0-9+.-]*:[^\s\p{Cc}]+$/iu, 'Must be a link, such as myapp://settings');

/**
 * The tools that test mobile apps on phones that a Mac lends. A workspace only ever sees its own phones,
 * and never learns which Mac has them.
 */
export const PHONE_TOOLS = {
  phoneBorrow: {
    name: 'phone_borrow',
    description:
      'Borrow a clean iPhone or Android phone to test an app. If none is free, it says your place in ' +
      'line: a message then tells you when the phone is ready, so do not keep asking. Asking again ' +
      'keeps your place, and can change the ports. The phone is taken back after 5 minutes without a ' +
      'call, or after 30 if others wait. Return it once you are done.',
    input: z
      .strictObject({
        ...PhoneInputSchema.shape,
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
      })
      .refine(({platform, full}) => platform === 'ios' || full !== true, {
        path: ['full'],
        error: 'Only an iPhone can be full',
      }),
  },
  phoneReturn: {
    name: 'phone_return',
    description:
      'Give a borrowed phone back, or leave the line for one. All that is on the phone is deleted.',
    input: PhoneInputSchema,
  },
  phoneInstall: {
    name: 'phone_install',
    description: 'Install a finished build of an app on a borrowed phone.',
    input: z.strictObject({
      ...PhoneInputSchema.shape,
      build: BuildRefSchema.describe('The ID of the build'),
    }),
  },
  phoneOpen: {
    name: 'phone_open',
    description:
      'Start an app on a borrowed phone, or open a link, and return the screen as it is then.',
    input: z
      .strictObject({
        ...PhoneInputSchema.shape,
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
    input: z.strictObject({
      ...PhoneInputSchema.shape,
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
    input: z.strictObject({...PhoneInputSchema.shape, element: ElementSchema}),
  },
  phoneType: {
    name: 'phone_type',
    description:
      'Type into a field on a borrowed phone, and return what changed on the screen. Without an ' +
      'element, it types into the field that has the focus.',
    input: z
      .strictObject({
        ...PhoneInputSchema.shape,
        text: TextSchema.min(1).max(4_000),
        element: ElementSchema.optional(),
        clear: z.boolean().default(false).describe('Whether to empty the field first'),
        submit: z.boolean().default(false).describe('Whether to press Return at the end'),
      })
      .refine(({element, clear}) => element !== undefined || !clear, {
        path: ['clear'],
        error: 'Must name the element to empty',
      }),
  },
  phoneScroll: {
    name: 'phone_scroll',
    description: 'Scroll on a borrowed phone, and return what changed on the screen.',
    input: z.strictObject({
      ...PhoneInputSchema.shape,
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
    input: PhoneInputSchema,
  },
  phoneLogs: {
    name: 'phone_logs',
    description:
      'Return what the app on a borrowed phone logged since the last call, and its crashes.',
    input: PhoneInputSchema,
  },
} as const satisfies Record<string, ToolDefinition>;
