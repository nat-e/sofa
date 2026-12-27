import {execFileSync} from 'node:child_process';
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {gzipSync} from 'node:zlib';

/** What to put in an archive. */
interface ArchiveOptions {
  /** The names to give to files at the top, instead of their own. `tar` would refuse some of them. */
  names?: {[name: string]: string};
}

/** Returns a compressed tar archive of a folder, as a workspace sends it. */
export function createArchive(folder: string, {names}: ArchiveOptions = {}): Buffer {
  if (names) {
    const entries = Object.entries(names).map(([name, path]) =>
      entry(path, readFileSync(join(folder, name))),
    );
    return gzipSync(Buffer.concat([...entries, Buffer.alloc(1_024)]));
  }
  const archive = execFileSync('tar', ['-cf', '-', '--format=pax', '--', ...readdirSync(folder)], {
    cwd: folder,
    env: {...process.env, LC_ALL: 'en_US.UTF-8', COPYFILE_DISABLE: '1'},
  });
  return gzipSync(archive);
}

/** Returns a file of a tar archive, with its header. */
function entry(path: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(path, 0);
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  // The checksum counts itself as spaces
  header.write('        ', 148);
  header.write('0', 156);
  header.write('ustar\x0000', 257);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([header, content, padding]);
}
