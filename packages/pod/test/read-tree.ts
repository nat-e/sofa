import {lstatSync, readdirSync, readFileSync, readlinkSync} from 'node:fs';
import {join} from 'node:path';

/**
 * Returns the mode, time and content of everything in a folder, by path. A folder has no content, and
 * the time of a link is left out, as Node's tests cannot set it.
 */
export function readTree(root: string, folder = ''): Record<string, unknown> {
  const tree: Record<string, unknown> = {};
  for (const name of readdirSync(join(root, folder)).toSorted()) {
    const path = join(folder, name);
    const stats = lstatSync(join(root, path));
    if (stats.isSymbolicLink()) {
      tree[path] = {link: readlinkSync(join(root, path))};
      continue;
    }
    const entry = {mode: (stats.mode & 0o777).toString(8), mtime: stats.mtime.toISOString()};
    if (stats.isDirectory()) {
      tree[path] = entry;
      Object.assign(tree, readTree(root, path));
    } else {
      tree[path] = {
        ...entry,
        content: stats.isFile() ? readFileSync(join(root, path), 'utf8') : null,
      };
    }
  }
  return tree;
}
