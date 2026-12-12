// input: Portable file and directory paths plus explicit path semantics
// output: Browser-safe normalized paths and prefix comparisons
// pos: Pure path comparison leaf shared by UI and Node runtimes

export type PathPlatform = 'posix' | 'win32';

function normalizeSeparators(inputPath: string): string {
  return inputPath.replace(/\\/g, '/');
}

function stripWindowsExtendedPrefix(inputPath: string): string {
  const normalized = normalizeSeparators(inputPath);
  if (/^\/\/\?\/UNC\//i.test(normalized)) return `//${normalized.slice(8)}`;
  if (normalized.startsWith('//?/')) return normalized.slice(4);
  return normalized;
}

export function isWindowsPath(inputPath: string): boolean {
  const normalized = normalizeSeparators(inputPath);
  return (
    /^[A-Za-z]:(?:\/|$)/.test(normalized) ||
    /^\/\/[^/]+\/[^/]+/.test(normalized) ||
    normalized.startsWith('//?/')
  );
}

function resolvePlatform(
  filePath: string,
  dirPath: string,
  platform: PathPlatform,
): PathPlatform {
  return platform === 'win32' || isWindowsPath(filePath) || isWindowsPath(dirPath)
    ? 'win32'
    : 'posix';
}

function normalizeInternal(inputPath: string, platform: PathPlatform, lowercase: boolean): string {
  const input = platform === 'win32'
    ? stripWindowsExtendedPrefix(inputPath)
    : normalizeSeparators(inputPath);

  let root = '';
  let rest = input;

  if (platform === 'win32') {
    const drive = /^([A-Za-z]):(?:\/|$)/.exec(rest);
    if (drive) {
      root = `${drive[1]!.toLowerCase()}:/`;
      rest = rest.slice(drive[0].length);
    } else if (/^\/\/[^/]+\/[^/]+/.test(rest)) {
      const uncParts = rest.slice(2).split('/');
      const server = uncParts.shift() ?? '';
      const share = uncParts.shift() ?? '';
      root = `//${server}/${share}/`;
      rest = uncParts.join('/');
    } else if (rest.startsWith('/')) {
      root = '/';
      rest = rest.slice(1);
    }
  } else if (rest.startsWith('/')) {
    root = '/';
    rest = rest.slice(1);
  }

  const segments: string[] = [];
  for (const segment of rest.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      const previous = segments[segments.length - 1];
      if (previous && previous !== '..') {
        segments.pop();
      } else if (!root) {
        segments.push(segment);
      }
      continue;
    }
    segments.push(segment);
  }

  let normalized = root + segments.join('/');
  if (!normalized && root) normalized = root;
  return lowercase ? normalized.toLowerCase() : normalized;
}

export function normalizePath(inputPath: string): string {
  return normalizeSeparators(inputPath);
}

export function normalizePathForPlatform(
  inputPath: string,
  platform: PathPlatform,
): string {
  const effectivePlatform = resolvePlatform(inputPath, '', platform);
  return normalizeInternal(inputPath, effectivePlatform, effectivePlatform === 'win32');
}

export function pathStartsWithForPlatform(
  filePath: string,
  dirPath: string,
  platform: PathPlatform,
): boolean {
  const effectivePlatform = resolvePlatform(filePath, dirPath, platform);
  const normalizedFile = normalizeInternal(filePath, effectivePlatform, effectivePlatform === 'win32');
  const normalizedDir = normalizeInternal(dirPath, effectivePlatform, effectivePlatform === 'win32');
  if (!normalizedFile || !normalizedDir) return false;
  if (normalizedFile === normalizedDir) return true;
  const prefix = normalizedDir.endsWith('/') ? normalizedDir : `${normalizedDir}/`;
  return normalizedFile.startsWith(prefix);
}

export function stripPathPrefixForPlatform(
  filePath: string,
  prefix: string,
  platform: PathPlatform,
): string {
  const effectivePlatform = resolvePlatform(filePath, prefix, platform);
  const normalizedFile = normalizeInternal(filePath, effectivePlatform, effectivePlatform === 'win32');
  const normalizedPrefix = normalizeInternal(prefix, effectivePlatform, effectivePlatform === 'win32');
  if (!normalizedFile || !normalizedPrefix || normalizedFile === normalizedPrefix) return filePath;

  const prefixWithSlash = normalizedPrefix.endsWith('/') ? normalizedPrefix : `${normalizedPrefix}/`;
  if (!normalizedFile.startsWith(prefixWithSlash)) return filePath;

  const displayFile = normalizeInternal(filePath, effectivePlatform, false);
  const displayPrefix = normalizeInternal(prefix, effectivePlatform, false);
  const prefixLength = displayPrefix.endsWith('/') ? displayPrefix.length : displayPrefix.length + 1;
  return displayFile.slice(prefixLength);
}
