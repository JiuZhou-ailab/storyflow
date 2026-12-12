// input: Cross-platform and Windows-specific filesystem paths (drive letters, junctions, \\?\ extended prefixes)
// output: Regression coverage for platform-aware path normalization and prefix authorization checks
// pos: Guards pathStartsWith against Windows case, drive-root, and extended-length prefix mismatches

import { describe, expect, it } from 'bun:test';
import {
  normalizePathForPlatform,
  pathStartsWithForPlatform,
  stripPathPrefixForPlatform,
} from './paths.ts';

describe('Windows path normalization and containment', () => {
  it('matches Windows paths regardless of drive/folder casing and separator direction', () => {
    expect(
      pathStartsWithForPlatform(
        'c:\\users\\alice\\OneDrive\\Documents\\Novel\\chapters',
        'C:/Users/Alice/OneDrive/Documents/Novel',
        'win32',
      ),
    ).toBe(true);
  });

  it('strips \\\\?\\ and \\\\?\\UNC\\ extended-length prefixes before comparing', () => {
    expect(
      normalizePathForPlatform('\\\\?\\C:\\Users\\Alice\\OneDrive\\Documents\\Novel', 'win32'),
    ).toBe('c:/users/alice/onedrive/documents/novel');
    expect(
      pathStartsWithForPlatform(
        '\\\\?\\C:\\Users\\Alice\\OneDrive\\Documents\\Novel\\chapters',
        'C:\\Users\\Alice\\OneDrive\\Documents\\Novel',
        'win32',
      ),
    ).toBe(true);
    expect(
      pathStartsWithForPlatform(
        '\\\\?\\UNC\\fileserver\\share\\Novel\\ch1',
        '\\\\fileserver\\share\\Novel',
        'win32',
      ),
    ).toBe(true);
  });

  it('handles Windows drive roots without double-slash mismatches and rejects sibling prefixes', () => {
    expect(pathStartsWithForPlatform('C:\\Novel', 'C:\\', 'win32')).toBe(true);
    expect(
      pathStartsWithForPlatform(
        'C:\\Users\\Alice\\Documents2\\Novel',
        'C:\\Users\\Alice\\Documents',
        'win32',
      ),
    ).toBe(false);
  });

  it('resolves dot segments before checking containment', () => {
    expect(
      pathStartsWithForPlatform(
        'C:\\Users\\Alice\\workspace\\drafts\\..\\final\\chapter.md',
        'c:/users/alice/WORKSPACE/final',
        'win32',
      ),
    ).toBe(true);
    expect(
      stripPathPrefixForPlatform(
        'C:\\Users\\Alice\\workspace\\drafts\\..\\final\\Chapter.md',
        'c:/users/alice/WORKSPACE',
        'win32',
      ),
    ).toBe('final/Chapter.md');
  });

  it('uses the same Windows normalization when a POSIX browser views a Windows path', () => {
    const filePath = 'C:\\Users\\Alice\\ws\\docs\\ch1.md';
    const prefix = 'C:/Users/Alice/ws';

    expect(pathStartsWithForPlatform(filePath, prefix, 'linux')).toBe(true);
    expect(stripPathPrefixForPlatform(filePath, prefix, 'linux')).toBe('docs/ch1.md');
  });

  it('normalizes and strips UNC share roots without dropping the share separator', () => {
    expect(
      normalizePathForPlatform('\\\\fileserver\\share\\Novel\\ch1', 'win32'),
    ).toBe('//fileserver/share/novel/ch1');
    expect(
      pathStartsWithForPlatform(
        '\\\\fileserver\\share\\Novel\\Chapter.md',
        '\\\\fileserver\\share',
        'win32',
      ),
    ).toBe(true);
    expect(
      stripPathPrefixForPlatform(
        '\\\\?\\UNC\\fileserver\\share\\Novel\\Chapter.md',
        '\\\\FILESERVER\\SHARE',
        'win32',
      ),
    ).toBe('Novel/Chapter.md');
    expect(
      pathStartsWithForPlatform(
        '\\\\fileserver\\share2\\Novel\\Chapter.md',
        '\\\\fileserver\\share',
        'win32',
      ),
    ).toBe(false);
  });

  it('keeps POSIX paths case-sensitive and ignores empty prefixes', () => {
    expect(normalizePathForPlatform('///Users/Alice/ws/Ch1.md', 'linux')).toBe('/Users/Alice/ws/Ch1.md');
    expect(pathStartsWithForPlatform('/Users/Alice/WS/ch1.md', '/Users/Alice/ws', 'linux')).toBe(false);
    expect(pathStartsWithForPlatform('/Users/Alice/ws/ch1.md', '', 'linux')).toBe(false);
    expect(stripPathPrefixForPlatform('/Users/Alice/ws/ch1.md', '', 'linux')).toBe('/Users/Alice/ws/ch1.md');
  });
});
