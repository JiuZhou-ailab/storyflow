import { expect, test } from 'bun:test';
import { normalizePath, pathStartsWith, stripPathPrefix } from '@craft-agent/core/utils';

test('core/utils preserves the legacy path helper semantics', () => {
  const file = 'C:\\Books\\Drafts\\Chapter.md';
  expect(normalizePath(file)).toBe('C:/Books/Drafts/Chapter.md');
  expect(pathStartsWith(file, 'C:/Books')).toBe(true);
  expect(stripPathPrefix(file, 'C:/Books')).toBe('Drafts/Chapter.md');

  expect(pathStartsWith(file, 'C:/Book')).toBe(false);
  expect(stripPathPrefix(file, 'C:/Book')).toBe(file);
  expect(pathStartsWith(file, 'C:/books')).toBe(false);
  expect(stripPathPrefix(file, 'C:/books')).toBe(file);

  expect(pathStartsWith(file, file)).toBe(true);
  expect(stripPathPrefix(file, file)).toBe(file);
});
