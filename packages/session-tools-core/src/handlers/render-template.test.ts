import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTemplate } from '../templates/loader.ts';
import { handleRenderTemplate } from './render-template.ts';

describe('render_template paths', () => {
  let workspacePath: string;
  let sourcePath: string;
  let dataPath: string;
  const render = (source = 'demo', template = 'card', title = 'Hello') => handleRenderTemplate(
    { workspacePath, dataPath } as never, { source, template, data: { title } }
  );

  beforeEach(() => {
    workspacePath = mkdtempSync(join(tmpdir(), 'render-template-'));
    dataPath = join(workspacePath, 'data');
    sourcePath = join(workspacePath, 'sources', 'demo');
    mkdirSync(join(sourcePath, 'templates'), { recursive: true });
    writeFileSync(join(sourcePath, 'templates', 'card.html'), '<p>{{title}}</p>');
  });
  afterEach(() => rmSync(workspacePath, { recursive: true, force: true }));

  it('renders into the session data directory', async () => {
    expect((await render()).isError).toBe(false);
    const [file] = readdirSync(dataPath);
    expect(readFileSync(join(dataPath, file!), 'utf8')).toBe('<p>Hello</p>');
  });

  it('keeps both renders of the same template in one millisecond', async () => {
    const clock = spyOn(Date, 'now').mockReturnValue(356);
    try {
      const results = await Promise.all([render(), render('demo', 'card', 'Second')]);
      expect(results.map(result => result.isError)).toEqual([false, false]);
      const contents = readdirSync(dataPath).map(file => readFileSync(join(dataPath, file), 'utf8'));
      expect(contents.sort()).toEqual(['<p>Hello</p>', '<p>Second</p>']);
    } finally {
      clock.mockRestore();
    }
  });

  it('requires single names in both arguments and the loader', async () => {
    for (const name of ['', '.', 'x/y', 'x\\y', 'a..b', ' demo', 'card ', ' . ']) {
      expect((await render(name)).content[0]?.text).toContain('single names');
      expect((await render('demo', name)).content[0]?.text).toContain('single names');
    }
    writeFileSync(join(sourcePath, 'outside.html'), 'outside');
    expect(loadTemplate(sourcePath, '../outside')).toBeNull();
  });

  it('rejects linked sources, templates and output directories', async () => {
    symlinkSync(sourcePath, join(workspacePath, 'sources', 'alias'), 'dir');
    expect((await render('alias')).isError).toBe(true);
    const outside = join(workspacePath, 'outside.html');
    writeFileSync(outside, 'outside');
    symlinkSync(outside, join(sourcePath, 'templates', 'linked.html'));
    expect((await render('demo', 'linked')).isError).toBe(true);
    symlinkSync(workspacePath, dataPath, 'dir');
    expect((await render()).isError).toBe(true);
  });

  it('never overwrites an output symlink target', async () => {
    mkdirSync(dataPath);
    const outside = join(workspacePath, 'outside.html');
    writeFileSync(outside, 'original');
    symlinkSync(outside, join(dataPath, 'demo-card-356-12345678.html'));
    const uuid = spyOn(crypto, 'randomUUID').mockReturnValue('12345678-0000-4000-8000-000000000000');
    const clock = spyOn(Date, 'now').mockReturnValue(356);
    try {
      expect((await render()).isError).toBe(true);
      expect(readFileSync(outside, 'utf8')).toBe('original');
    } finally {
      uuid.mockRestore();
      clock.mockRestore();
    }
  });
});
