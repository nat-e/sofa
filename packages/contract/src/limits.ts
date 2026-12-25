/**
 * The most characters of the question a workspace waits for an answer to. Exported apart from the
 * schemas, so that `pi-bridge` can use it without bundling Zod.
 */
export const MAX_WAITING_FOR_LENGTH = 200;
