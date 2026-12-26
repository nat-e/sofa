/** @fileoverview The empty files that say what has happened to a volume, by their path in it. */

/** Says that a workspace has its files, which no copy may replace. */
export const INITIALIZED_MARKER = '.sofa-initialized';
/** Says that a workspace is getting its files. What is there comes from an attempt that stopped. */
export const CLONING_MARKER = '.sofa-cloning';
/** Says that a workspace has a prepared copy, whose repos are not on their branch yet. */
export const FROM_PREPARED_MARKER = '.sofa-from-prepared';
/** Says that Pi has started once, and so got the workspace's prompt. */
export const STARTED_MARKER = 'home/.local/state/sofa/started';
