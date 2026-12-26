const MAX_LENGTH = 500;

/** Returns a reason that fits a line of a terminal, which control characters could command. */
export function toSingleLine(reason: string): string {
  return reason
    .replaceAll(/[\s\p{Cc}]+/gu, ' ')
    .trim()
    .slice(0, MAX_LENGTH);
}
