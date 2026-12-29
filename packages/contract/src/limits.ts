/**
 * The most characters of the question a workspace waits for an answer to. Exported apart from the
 * schemas, so that `pi-bridge` can use it without bundling Zod.
 */
export const MAX_WAITING_FOR_LENGTH = 200;

/** The most characters of what a workspace's Pi last said, which others of its project can read. */
export const MAX_LAST_OUTPUT_LENGTH = 4_000;
