import {z} from 'zod';

/** One invalid field of a request or a file. `path` is empty when the whole value is invalid. */
export const ValidationDetailSchema = z.object({
  path: z.string(),
  message: z.string(),
});
/** The path and problem of an invalid field, such as `repos.0.name`. */
export type ValidationDetail = z.infer<typeof ValidationDetailSchema>;

/** The body of every error response. `code` is any string, so older CLIs accept new codes. */
export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    minVersion: z.string().optional(),
    details: z.array(ValidationDetailSchema).optional(),
  }),
});
/** The error a failed request answers with. */
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;

/** Returns the invalid fields a failed Zod validation reports. */
export function validationDetails(error: z.ZodError): ValidationDetail[] {
  return error.issues.flatMap(issue => {
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map(key => ({
        path: [...issue.path, key].join('.'),
        message: 'Unknown field',
      }));
    }
    // Zod nests the problem of a record's key
    const message = issue.code === 'invalid_key' ? issue.issues[0]?.message : undefined;
    return [{path: issue.path.join('.'), message: message ?? issue.message}];
  });
}
