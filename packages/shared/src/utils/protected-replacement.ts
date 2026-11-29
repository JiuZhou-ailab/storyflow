// input: An existing file path and its replacement content
// output: Atomic replacement with matching access controls, or a reason it was skipped
// pos: Shared filesystem primitive for restricted automation files

import { randomUUID } from 'node:crypto';
import { closeSync, fchmodSync, fchownSync, fstatSync, lstatSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readAccessSignatureSync } from './file-access.ts';
import { retryTransientFsErrorSync } from './files.ts';

/**
 * The caller validates the path. The sibling temp file gets content only after
 * its owner and extended access match the original, and gets the original mode
 * before publication. Access mismatches return a reason; write errors throw.
 */
export function replaceProtectedFileSync(filePath: string, data: string): string | null {
  let original;
  try { original = statSync(filePath); } catch { return 'its access controls could not be read'; }
  if (!original.isFile()) return 'the target is not a regular file';
  const signature = readAccessSignatureSync(filePath);
  if (signature === null) return 'its access controls could not be read';

  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(tmpPath, 'wx', 0o600);
  let published = false;
  try {
    try {
      const stats = fstatSync(fd);
      if (stats.uid !== original.uid || stats.gid !== original.gid) {
        try { fchownSync(fd, original.uid, original.gid); } catch {
          return 'the temp file owner could not match the original';
        }
      }
      if (readAccessSignatureSync(tmpPath) !== signature) {
        return 'the temp file access controls could not match the original';
      }
      writeFileSync(fd, data, 'utf-8');
      const mode = original.mode & 0o7777;
      try { fchmodSync(fd, mode); } catch { return 'the temp file mode could not match the original'; }
      if ((fstatSync(fd).mode & 0o7777) !== mode) {
        return 'the temp file mode could not match the original';
      }
    } finally {
      closeSync(fd);
    }

    return retryTransientFsErrorSync(() => {
      const current = lstatSync(filePath);
      if (!current.isFile() || current.dev !== original.dev || current.ino !== original.ino
        || current.ctimeMs !== original.ctimeMs || current.mtimeMs !== original.mtimeMs) {
        return 'the target changed before replacement';
      }
      renameSync(tmpPath, filePath);
      published = true;
      return null;
    });
  } finally {
    if (!published) {
      try { unlinkSync(tmpPath); } catch {}
    }
  }
}
