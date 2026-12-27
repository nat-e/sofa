/** Writes a line to the log of `sofa-mac`. Never pass it a command, its output or the text of an error. */
export function log(
  message: string,
  fields: {[name: string]: string | number | boolean} = {},
): void {
  console.info(JSON.stringify({time: new Date().toISOString(), message, ...fields}));
}
