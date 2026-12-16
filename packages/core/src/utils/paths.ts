// Keep the pre-#337 separator-only, case-sensitive behavior for one release.

/** @deprecated Use normalizePath from @craft-agent/shared/utils/path-compare. */
export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/');
}

/** @deprecated Use pathStartsWithForPlatform from @craft-agent/shared/utils/path-compare. */
export function pathStartsWith(filePath: string, dirPath: string): boolean {
  const file = normalizePath(filePath);
  const dir = normalizePath(dirPath);
  return file === dir || file.startsWith(dir + '/');
}

/** @deprecated Use stripPathPrefixForPlatform from @craft-agent/shared/utils/path-compare. */
export function stripPathPrefix(filePath: string, prefix: string): string {
  const file = normalizePath(filePath);
  const directory = normalizePath(prefix) + '/';
  return file.startsWith(directory) ? file.slice(directory.length) : filePath;
}
