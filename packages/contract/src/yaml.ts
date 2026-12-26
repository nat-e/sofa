import {Document, LineCounter, parseDocument, Scalar, visit} from 'yaml';
import type {ValidationDetail} from './error.ts';

/** The value of a YAML text, or everything wrong with it. */
type ReadYamlResult = {ok: true; value: unknown} | {ok: false; errors: ValidationDetail[]};

/** Reads YAML that the user wrote. The errors tell where they are. */
export function readYaml(source: string): ReadYamlResult {
  const lineCounter = new LineCounter();
  const document = parseDocument(source, {
    lineCounter,
    logLevel: 'error',
    prettyErrors: false,
    uniqueKeys: true,
    version: '1.2',
  });
  // Such as an unknown tag, whose value would be read as plain text
  const problems = [...document.errors, ...document.warnings];
  if (problems.length > 0) {
    const errors = problems.map(({message, pos}) => {
      const {line, col} = lineCounter.linePos(pos[0]);
      return {path: '', message: `${message} (line ${line}, column ${col})`};
    });
    return {ok: false, errors};
  }

  try {
    return {ok: true, value: document.toJS()};
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    // Aliases are only resolved here
    return {ok: false, errors: [{path: '', message: error.message}]};
  }
}

/** Returns the YAML that `readYaml` reads back as the same fields. Leaves out undefined ones. */
export function formatYaml(fields: Record<string, unknown>): string {
  const document = new Document(fields, {aliasDuplicateObjects: false});
  visit(document, {
    Scalar(_key, node) {
      if (typeof node.value === 'string' && isUnsafeAsBlock(node.value)) {
        node.type = Scalar.QUOTE_DOUBLE;
      }
    },
  });
  return document.toString({lineWidth: 0});
}

/**
 * Returns whether text must be quoted instead of written as a block: `yaml` misreads a block of only
 * whitespace, and empty lines at the end of a block could end the file.
 */
function isUnsafeAsBlock(text: string): boolean {
  return text.includes('\n') && (text.trim() === '' || text.endsWith('\n\n'));
}
