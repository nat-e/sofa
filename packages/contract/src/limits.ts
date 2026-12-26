/**
 * The most characters of the question a workspace waits for an answer to. Exported apart from the
 * schemas, so that `pi-bridge` can use it without bundling Zod.
 */
export const MAX_WAITING_FOR_LENGTH = 200;

/** The most characters of what a workspace's Pi last said, which its project's desk can read. */
export const MAX_LAST_OUTPUT_LENGTH = 4_000;

/** The most characters of the reason why a job failed. */
export const MAX_JOB_FAILURE_REASON_LENGTH = 500;

/** The most characters of the line that says what a proposed workspace is for. */
export const MAX_PROPOSAL_SUMMARY_LENGTH = 200;

/** The times in a row that events can wake a workspace, before it stays asleep until the user acts. */
export const MAX_AUTO_WAKES_IN_A_ROW = 5;
