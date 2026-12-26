import {z} from 'zod';

/** Returns the millicores of a CPU quantity above 0 such as `250m` or `0.5`, or else null. */
function parseCpu(quantity: string): bigint | null {
  const match = /^(?:(?<millicores>\d+)m|(?<cores>\d+)(?:\.(?<decimals>\d{1,3}))?)$/.exec(quantity);
  if (!match) {
    return null;
  }
  const {millicores, cores = '', decimals = ''} = match.groups ?? {};
  return BigInt(millicores ?? cores + decimals.padEnd(3, '0')) || null;
}

const BYTES_PER_UNIT = new Map([
  ['Mi', 2n ** 20n],
  ['Gi', 2n ** 30n],
  ['Ti', 2n ** 40n],
]);

/** Returns the bytes of a quantity of memory or storage above 0 such as `3Gi`, or else null. */
function parseBytes(quantity: string): bigint | null {
  const [, amount = '', unit = ''] = /^(\d+)([MGT]i)$/.exec(quantity) ?? [];
  const bytesPerUnit = BYTES_PER_UNIT.get(unit);
  return bytesPerUnit === undefined ? null : BigInt(amount) * bytesPerUnit || null;
}

// Quantities are kept as the user wrote them. YAML reads one like `4` as a number
const CpuSchema = z.preprocess(
  value => (typeof value === 'number' ? `${value}` : value),
  z
    .string()
    .refine(value => parseCpu(value) !== null, 'Must be CPU cores above 0, such as 250m or 4'),
);

const BytesSchema = z
  .string()
  .refine(
    value => parseBytes(value) !== null,
    'Must be a whole number above 0 with Mi, Gi or Ti, such as 512Mi',
  );

/**
 * Returns whether a pod that needs these resources also works with those of `available`: whether its
 * memory limit and its disk are at most as large. An invalid quantity never fits.
 */
export function fitsResources(needed: Resources, available: Resources): boolean {
  const quantities = [
    [needed.limits.memory, available.limits.memory],
    [needed.storage, available.storage],
  ] as const;
  return quantities.every(([need, limit]) => {
    const [neededBytes, availableBytes] = [parseBytes(need), parseBytes(limit)];
    return neededBytes !== null && availableBytes !== null && neededBytes <= availableBytes;
  });
}

/** The resources of each workspace of a project, as the user writes them. */
export const ResourcesConfigSchema = z
  .strictObject({
    requests: z.strictObject({cpu: CpuSchema, memory: BytesSchema}),
    limits: z.strictObject({cpu: CpuSchema.nullable().default(null), memory: BytesSchema}),
    storage: BytesSchema,
  })
  .superRefine(({requests, limits}, context) => {
    const quantities = {
      cpu: [parseCpu(requests.cpu), limits.cpu === null ? null : parseCpu(limits.cpu)],
      memory: [parseBytes(requests.memory), parseBytes(limits.memory)],
    } as const;
    for (const [resource, [request, limit]] of Object.entries(quantities)) {
      // Null without a limit, or if it is invalid, which has its own error
      if (request !== null && limit !== null && request > limit) {
        context.addIssue({
          code: 'custom',
          path: ['requests', resource],
          message: `Must be at most limits.${resource}`,
        });
      }
    }
  });

/** The resources of each workspace of a stored project. */
export const ResourcesSchema = z.object({
  /** The CPU and memory that Kubernetes reserves for a workspace, services included. */
  requests: z.object({cpu: z.string(), memory: z.string()}),
  /** The most a workspace can use. Without a limit of CPU, `cpu` is null. */
  limits: z.object({cpu: z.string().nullable(), memory: z.string()}),
  /** The size of a workspace's disk. */
  storage: z.string(),
});
/** The CPU, memory and disk of each workspace of a project, in Kubernetes's notation. */
export type Resources = z.infer<typeof ResourcesSchema>;
