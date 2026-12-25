import {AgentStateSchema} from '@sofa/contract';
import {z} from 'zod';

const TabStateSchema = z.object({
  type: z.literal('state'),
  state: AgentStateSchema,
  /** The question a `waiting` Pi asks. */
  waitingFor: z.string().optional(),
});

/** A line that `sofa-agent` receives: the state of a Pi tab, or that the workspace is set up. */
export const AgentMessageSchema = z.discriminatedUnion('type', [
  TabStateSchema,
  z.object({type: z.literal('ready')}),
]);
/** The state of a Pi tab. It lasts until the tab sends another one or disconnects. */
export type TabState = z.infer<typeof TabStateSchema>;
/** A message to `sofa-agent`, sent as a line of JSON. */
export type AgentMessage = z.infer<typeof AgentMessageSchema>;
