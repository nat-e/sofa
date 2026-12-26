import {z} from 'zod';

/** The body of `GET /v1/settings`, and of a successful `PATCH`. */
export const SettingsSchema = z.object({
  paused: z.boolean(),
  maxLargeWorkspaces: z.number().int().positive(),
});
/** The control plane's settings: whether all of Sofa is paused, and its limits. */
export type Settings = z.infer<typeof SettingsSchema>;

/** The body of `PATCH /v1/settings`. What it leaves out stays as it is. */
export const UpdateSettingsRequestSchema = z
  .strictObject({
    paused: z.boolean().optional(),
    maxLargeWorkspaces: z.int32().min(1).optional(),
  })
  .refine(
    changes => Object.values(changes).some(value => value !== undefined),
    'Must change at least one field',
  );
/** The changes to the settings. */
export type UpdateSettingsRequest = z.infer<typeof UpdateSettingsRequestSchema>;
