import {stripVTControlCharacters} from 'node:util';

/** The most characters of a text that a table only shows the start of. */
const MAX_EXCERPT_LENGTH = 60;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Returns rows as text, with aligned columns. The first row has the titles. Cells have no escape
 * sequences, and spaces for control characters.
 */
export function formatTable(rows: string[][]): string {
  const cleanRows = rows.map(cells => cells.map(cell => stripControls(cell)));
  const widths = cleanRows[0]?.map((_, column) =>
    Math.max(...cleanRows.map(cells => cells[column]?.length ?? 0)),
  );
  return cleanRows
    .map(cells =>
      cells
        .map((cell, column) => cell.padEnd(widths?.[column] ?? 0))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

/**
 * Returns a text without escape sequences, and with spaces for the other control characters, which could
 * break a line or command the terminal.
 */
export function stripControls(text: string): string {
  return stripVTControlCharacters(text).replaceAll(/\p{Cc}+/gu, ' ');
}

/** Returns a text of several lines without the escape sequences and characters that command terminals. */
export function stripTerminalCommands(text: string): string {
  return stripVTControlCharacters(text).replaceAll(/(?![\n\t])\p{Cc}/gu, '');
}

/** Returns a text for a cell, or only its start, with an ellipsis, if it is long. */
export function formatExcerpt(text: string): string {
  const line = stripControls(text);
  // By code points, so as not to cut an emoji in half
  const characters = Array.from(line);
  return characters.length > MAX_EXCERPT_LENGTH
    ? `${characters.slice(0, MAX_EXCERPT_LENGTH - 1).join('')}…`
    : line;
}

/** Returns how long ago a time was, or its date if it is in the future. */
export function formatAge(since: string, now: number): string {
  const age = now - Date.parse(since);
  // The clocks of this machine and the server can differ a little
  if (age < -MINUTE_MS) {
    return new Date(since).toISOString().slice(0, 10);
  }
  if (age < MINUTE_MS) {
    return 'just now';
  }
  if (age < HOUR_MS) {
    return `${Math.floor(age / MINUTE_MS)}m ago`;
  }
  if (age < DAY_MS) {
    return `${Math.floor(age / HOUR_MS)}h ago`;
  }
  return `${Math.floor(age / DAY_MS)}d ago`;
}
