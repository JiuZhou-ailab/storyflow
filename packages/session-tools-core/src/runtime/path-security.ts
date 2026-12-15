import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';

function normalizePath(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function isWithin(base: string, target: string): boolean {
  const normalizedBase = normalizePath(base);
  const normalizedTarget = normalizePath(target);
  const rel = relative(normalizedBase, normalizedTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function realpathIfExists(path: string): string {
  return existsSync(path) ? realpathSync.native(path) : resolve(path);
}

/**
 * Lexical + symlink-aware containment check for existing paths.
 */
export function isPathWithinDirectory(targetPath: string, baseDir: string): boolean {
  const resolvedTarget = resolve(targetPath);
  const resolvedBase = resolve(baseDir);

  if (!isWithin(resolvedBase, resolvedTarget)) {
    return false;
  }

  const realBase = realpathIfExists(resolvedBase);
  const realTarget = realpathIfExists(resolvedTarget);
  return isWithin(realBase, realTarget);
}

/**
 * Containment check for output/creation paths.
 *
 * Prevents symlink escapes by validating the nearest existing ancestor's real path.
 */
export function isPathWithinDirectoryForCreation(targetPath: string, baseDir: string): boolean {
  const resolvedTarget = resolve(targetPath);
  const resolvedBase = resolve(baseDir);

  if (!isWithin(resolvedBase, resolvedTarget)) {
    return false;
  }

  const realBase = realpathIfExists(resolvedBase);

  if (existsSync(resolvedTarget)) {
    return isPathWithinDirectory(resolvedTarget, realBase);
  }

  let current = dirname(resolvedTarget);
  while (true) {
    if (existsSync(current)) {
      const realCurrent = realpathSync.native(current);
      return isWithin(realBase, realCurrent);
    }
    const parent = dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

/** Resolve the original path before reading. The directory itself must not be a link. */
export function resolveContainedFile(target: string, directory: string): string {
  const file = realpathSync.native(target);
  if (!lstatSync(directory).isDirectory() ||
      !isWithin(realpathSync.native(directory), file) || !statSync(file).isFile()) {
    throw new Error(`Expected a file inside ${directory}`);
  }
  return file;
}
