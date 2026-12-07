// input: User paths, process cwd, and optional Electron bundled-assets root
// output: Portable path helpers and deterministic bundled-resource resolution
// pos: Shared filesystem path boundary for desktop, headless, and development runtimes

/**
 * Path Portability Utilities
 *
 * Functions for making filesystem paths portable across machines.
 * Supports ~ and ${HOME} path variables for cross-machine compatibility.
 */

import { homedir } from 'os';
import { resolve, join, normalize, isAbsolute, posix, win32 } from 'path';
import { existsSync } from 'fs';

/**
 * Expand path variables (~, ${HOME}, $HOME) to absolute paths.
 *
 * @param inputPath - Path that may contain variables
 * @param basePath - Base path for relative path resolution (defaults to cwd)
 * @returns Absolute path with all variables expanded
 *
 * @example
 * expandPath('~')                    // '/Users/alice'
 * expandPath('~/Documents')          // '/Users/alice/Documents'
 * expandPath('${HOME}/projects')     // '/Users/alice/projects'
 * expandPath('/absolute/path')       // '/absolute/path' (unchanged)
 */
export function expandPath(inputPath: string, basePath?: string): string {
  if (!inputPath) return inputPath;

  let expanded = inputPath;
  const home = homedir();

  // Handle ~ alone
  if (expanded === '~') {
    return home;
  }

  // Handle ~/ prefix
  if (expanded.startsWith('~/')) {
    expanded = join(home, expanded.slice(2));
  }

  // Handle ${HOME} and $HOME variables
  expanded = expanded.replace(/\$\{HOME\}/g, home);
  expanded = expanded.replace(/\$HOME(?=\/|$)/g, home);

  // If still not absolute, resolve from base path
  if (!isAbsolute(expanded)) {
    const base = basePath || process.cwd();
    expanded = resolve(base, expanded);
  }

  return normalize(expanded);
}

/**
 * Convert absolute path to portable form.
 * If path is within home directory, converts to ~ prefix.
 *
 * @param absolutePath - Absolute path to convert
 * @returns Portable path (with ~ prefix if in home) or original if outside home
 *
 * @example
 * toPortablePath('/Users/alice')           // '~'
 * toPortablePath('/Users/alice/Documents') // '~/Documents'
 * toPortablePath('/var/log')               // '/var/log' (unchanged)
 */
export function toPortablePath(absolutePath: string): string {
  if (!absolutePath) return absolutePath;

  const home = homedir();
  const normalized = normalize(absolutePath);

  // Exact match with home directory
  if (normalized === home) {
    return '~';
  }

  // Path within home directory (handle both Unix and Windows separators)
  const homePrefix = home + '/';
  const homePrefixWin = home + '\\';

  if (normalized.startsWith(homePrefix)) {
    return '~/' + normalized.slice(homePrefix.length);
  }

  if (normalized.startsWith(homePrefixWin)) {
    return '~/' + normalized.slice(homePrefixWin.length);
  }

  // Path is outside home directory, keep as absolute
  return normalized;
}

/**
 * Check if a path contains unexpanded variables.
 */
export function hasPathVariables(path: string): boolean {
  if (!path) return false;
  return (
    path.startsWith('~') ||
    path.includes('${HOME}') ||
    path.includes('$HOME/')
  );
}

/**
 * Check if a path is already portable (has ~ prefix or is relative).
 */
export function isPortablePath(path: string): boolean {
  if (!path) return false;
  return path.startsWith('~') || path.startsWith('./') || !isAbsolute(path);
}

// ============================================================
// Cross-Platform Path Utilities
// ============================================================

/**
 * Normalize a path to use forward slashes for consistent cross-platform comparison.
 * Use this before comparing paths or using regex patterns on paths.
 *
 * @example
 * normalizePath('C:\\Users\\foo\\bar') // 'C:/Users/foo/bar'
 * normalizePath('/Users/foo/bar')      // '/Users/foo/bar' (unchanged)
 */
export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/');
}

function stripWindowsExtendedPrefix(inputPath: string): string {
  if (inputPath.startsWith('\\\\?\\UNC\\') || inputPath.startsWith('//?/UNC/')) {
    return '\\\\' + inputPath.slice(8);
  }
  if (inputPath.startsWith('\\\\?\\') || inputPath.startsWith('//?/')) {
    return inputPath.slice(4);
  }
  return inputPath;
}

/**
 * Normalize a path for comparison using an explicit platform semantics.
 * Useful both on native Windows and in cross-platform win32 unit tests.
 */
export function normalizePathForPlatform(
  inputPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    const stripped = stripWindowsExtendedPrefix(inputPath);
    const resolved = win32.resolve(stripped);
    return normalizePath(resolved).toLowerCase();
  }
  return normalizePath(posix.resolve(inputPath));
}

/**
 * Normalize a path for cross-platform comparison.
 * - Resolve to absolute
 * - Strip Windows extended-length prefixes (\\?\, \\?\UNC\)
 * - Convert backslashes to forward slashes
 * - Lowercase on Windows
 */
export function normalizePathForComparison(path: string): string {
  return normalizePathForPlatform(path, process.platform);
}

/**
 * Check if a file path starts with a directory path using explicit platform semantics.
 */
export function pathStartsWithForPlatform(
  filePath: string,
  dirPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalizedFile = normalizePathForPlatform(filePath, platform);
  const normalizedDir = normalizePathForPlatform(dirPath, platform);
  if (normalizedFile === normalizedDir) return true;
  const prefix = normalizedDir.endsWith('/') ? normalizedDir : `${normalizedDir}/`;
  return normalizedFile.startsWith(prefix);
}

/**
 * Check if a file path starts with a directory path (cross-platform).
 * Handles both Windows backslashes and Unix forward slashes.
 *
 * @example
 * pathStartsWith('C:\\Users\\foo\\file.txt', 'C:\\Users\\foo') // true
 * pathStartsWith('/home/user/file.txt', '/home/user')          // true
 * pathStartsWith('/home/user2/file.txt', '/home/user')         // false
 */
export function pathStartsWith(filePath: string, dirPath: string): boolean {
  return pathStartsWithForPlatform(filePath, dirPath, process.platform);
}

/**
 * Strip a directory prefix from a path (cross-platform).
 * Returns the relative path portion after the prefix.
 *
 * @example
 * stripPathPrefix('/home/user/docs/file.txt', '/home/user') // 'docs/file.txt'
 * stripPathPrefix('C:\\foo\\bar\\baz.txt', 'C:\\foo')       // 'bar/baz.txt'
 */
export function stripPathPrefix(filePath: string, prefix: string): string {
  const normalizedFile = normalizePathForComparison(filePath);
  const normalizedPrefix = normalizePathForComparison(prefix);
  const normalizedPrefixWithSlash = normalizedPrefix.endsWith('/') ? normalizedPrefix : `${normalizedPrefix}/`;
  if (normalizedFile.startsWith(normalizedPrefixWithSlash)) {
    return normalizedFile.slice(normalizedPrefixWithSlash.length);
  }
  return filePath;
}

// ============================================================
// Bundled Assets Resolution
// ============================================================

/**
 * Module-level base directory for bundled assets.
 * Set once at Electron startup via setBundledAssetsRoot(__dirname).
 * In non-Electron contexts (tests, dev mode), process.cwd() candidates are used.
 */
let _assetsRoot: string | undefined;

/**
 * Register the Electron main process directory as the root for bundled assets.
 * Call this once at app startup: setBundledAssetsRoot(__dirname)
 *
 * After this, getBundledAssetsDir('docs') will resolve to `<__dirname>/resources/docs/`
 * in the packaged app, or fall back to dev paths if that doesn't exist.
 */
export function setBundledAssetsRoot(dir: string): void {
  _assetsRoot = dir;
}

/**
 * Resolve the path to a bundled assets subdirectory.
 *
 * All bundled assets now live in resources/ which electron-builder handles natively.
 * Tries candidates in order:
 * 1. Electron packaged app: <assetsRoot>/resources/<subfolder>
 * 2. Dev: electron app resources folder (when running from apps/electron)
 * 3. Dev: monorepo electron resources folder (when running from repo root)
 * 4. Dev: dist output (after build:copy)
 *
 * Returns the first candidate that exists on disk, or undefined if none found.
 *
 * @param subfolder - Name of the assets subdirectory (e.g. 'docs', 'tool-icons', 'themes', 'permissions')
 */
export function getBundledAssetsDir(subfolder: string): string | undefined {
  const candidates = [
    // Electron packaged app (set via setBundledAssetsRoot at startup)
    ...(_assetsRoot ? [join(_assetsRoot, 'resources', subfolder)] : []),
    // Dev: electron app resources folder (when cwd is apps/electron)
    join(process.cwd(), 'resources', subfolder),
    // Dev: electron app resources folder (when cwd is the monorepo root)
    join(process.cwd(), 'apps', 'electron', 'resources', subfolder),
    // Dev: dist output (after build:copy)
    join(process.cwd(), 'dist', 'resources', subfolder),
  ];
  return candidates.find(p => existsSync(p));
}
