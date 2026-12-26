/**
 * Returns rows as text, with aligned columns. The first row has the titles. Control characters in
 * cells become spaces.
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

/** Replaces control characters, which could break a line or command the terminal, with spaces. */
export function stripControls(text: string): string {
  return text.replaceAll(/\p{Cc}+/gu, ' ');
}
