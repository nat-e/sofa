/** @fileoverview The empty files that say what has happened to a volume, by their path in it. */

/** The marker of a workspace that has its files, which no copy may replace. */
export const INITIALIZED_MARKER = '.sofa-initialized';
/** The marker of a workspace that is getting its files. Any there are from a stopped attempt. */
export const CLONING_MARKER = '.sofa-cloning';
/** The marker of a workspace with a prepared copy, whose repos are not on their branch yet. */
export const FROM_PREPARED_MARKER = '.sofa-from-prepared';
/** The marker of a workspace whose Pi has started once, and so got its prompt. */
export const STARTED_MARKER = 'home/.local/state/sofa/started';
