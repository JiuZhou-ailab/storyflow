// input: Persisted draft refs and real filesystem paths in an isolated host
// output: Attachment RPC authorization and size regression coverage
// pos: Exercises the user-file read trust boundary without mocking storage
import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runIsolatedJson } from '../../sessions/isolated-test-runner'

it('snapshots startup drafts once, resolving aliases and retaining the 50 MiB cap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'user-attachment-'))
  try {
    const result = runIsolatedJson<any>(dir, 'ATTACHMENTS', `
      import { writeFileSync, symlinkSync, openSync, ftruncateSync, closeSync } from 'node:fs';
      import { join } from 'node:path';
      import { registerFilesHandlers } from ${JSON.stringify(join(import.meta.dir, 'files.ts'))};
      import { initializeUserAttachmentAuthorization } from ${JSON.stringify(join(import.meta.dir, 'user-attachment-access.ts'))};
      import { setSessionDraft, deleteSessionDraft } from '@craft-agent/shared/config';
      import { RPC_CHANNELS } from '@craft-agent/shared/protocol';
      const dir = process.env.CRAFT_CONFIG_DIR;
      const allowed = join(dir, 'allowed.txt'), secret = join(dir, 'secret.txt');
      const alias = join(dir, 'alias.txt'), large = join(dir, 'large.txt');
      writeFileSync(allowed, 'allowed'); writeFileSync(secret, 'secret');
      symlinkSync(allowed, alias);
      const fd = openSync(large, 'w'); ftruncateSync(fd, 50 * 1024 * 1024 + 1); closeSync(fd);
      setSessionDraft('test', { text: '', attachments: [
        { path: join(dir, 'missing.txt'), name: 'missing' },
        { path: alias, name: 'allowed' }, { path: large, name: 'large' },
        { path: secret, name: 'inline', content: { type: 'text', mimeType: 'text/plain', size: 11, text: 'pasted text' } },
      ] });
      initializeUserAttachmentAuthorization();
      const handlers = new Map(), warnings = [];
      registerFilesHandlers({ handle: (key, fn) => handlers.set(key, fn) }, {
        platform: {
          logger: { info() {}, warn: (...args) => warnings.push(args), error() {}, debug() {} },
          imageProcessor: { process: async () => { throw new Error('not an image'); } },
        },
      });
      const read = path => handlers.get(RPC_CHANNELS.file.READ_USER_ATTACHMENT)({}, path);
      const allowedText = (await read(allowed))?.text;
      const aliasText = (await read(join(dir, 'unused', '..', 'alias.txt')))?.text;
      setSessionDraft('late', { text: '', attachments: [{ path: secret, name: 'secret' }] });
      initializeUserAttachmentAuthorization();
      const denied = await read(secret);
      const tooLarge = await read(large);
      deleteSessionDraft('test');
      const removed = (await read(allowed))?.text;
      console.log('ATTACHMENTS=' + JSON.stringify({ allowedText, aliasText, denied, tooLarge, removed, warnings: warnings.length }));
    `)
    expect(result.allowedText).toBe('allowed')
    expect(result.aliasText).toBe('allowed')
    expect(result.denied).toBeNull()
    expect(result.tooLarge).toBeNull()
    expect(result.removed).toBe('allowed')
    expect(result.warnings).toBeGreaterThanOrEqual(2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('preserves legacy reads and draft writes on remote hosts and remote workspaces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-attachment-'))
  try {
    const result = runIsolatedJson<any>(dir, 'REMOTE', `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { registerFilesHandlers } from ${JSON.stringify(join(import.meta.dir, 'files.ts'))};
      import { registerSettingsHandlers } from ${JSON.stringify(join(import.meta.dir, 'settings.ts'))};
      import { initializeUserAttachmentAuthorization } from ${JSON.stringify(join(import.meta.dir, 'user-attachment-access.ts'))};
      const path = join(process.env.CRAFT_CONFIG_DIR, 'remote.txt'); writeFileSync(path, 'legacy');
      const handlers = new Map();
      const server = { handle: (key, fn) => handlers.set(key, fn) };
      const deps = { resolveRuntimeWorkspaceById: () => ({ remoteServer: { url: 'wss://remote.test' } }),
        platform: { logger: { info(){}, warn(){}, error(){}, debug(){} } } };
      registerFilesHandlers(server, deps); registerSettingsHandlers(server, deps);
      const host = (await handlers.get('file:readUserAttachment')({}, path))?.text;
      initializeUserAttachmentAuthorization();
      const ctx = { workspaceId: 'remote' };
      await handlers.get('drafts:set')(ctx, 'remote', { text: '', attachments: [{ path, name: 'remote' }] });
      const remote = (await handlers.get('file:readUserAttachment')(ctx, path))?.text;
      const refs = (await handlers.get('drafts:get')(ctx, 'remote')).attachments.length;
      console.log('REMOTE=' + JSON.stringify({ host, remote, refs }));
    `)
    expect(result).toEqual({ host: 'legacy', remote: 'legacy', refs: 1 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('filters manuscript selections and reads complete authorized text with strict decoding and a 20 MiB limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'manuscript-'))
  try {
    const result = runIsolatedJson<any>(dir, 'IMPORT', `
      import { writeFileSync, readFileSync, truncateSync } from 'node:fs';
      import { join } from 'node:path';
      import { registerFilesHandlers } from ${JSON.stringify(join(import.meta.dir, 'files.ts'))};
      import { initializeUserAttachmentAuthorization, registerTrustedUserAttachment } from ${JSON.stringify(join(import.meta.dir, 'user-attachment-access.ts'))};
      import { RPC_CHANNELS } from '@craft-agent/shared/protocol';
      initializeUserAttachmentAuthorization();
      const handlers = new Map(), filters = [];
      registerFilesHandlers({
        handle: (key, fn) => handlers.set(key, fn),
        invokeClient: (_, channel, spec) => { filters.push(spec.filters.map(f => f.extensions)); return { canceled: true }; }
      }, { platform: { logger: { info(){}, warn(){}, error(){}, debug(){} } } });
      const dialog = handlers.get(RPC_CHANNELS.file.OPEN_DIALOG);
      await dialog({}); await dialog({}, 'manuscript');
      const path = join(process.env.CRAFT_CONFIG_DIR, 'draft.TXT');
      const read = (file = path) => handlers.get(RPC_CHANNELS.file.READ_USER_ATTACHMENT)({}, file, 'manuscript');
      const long = '章'.repeat(300000) + '末尾';
      writeFileSync(path, '\\uFEFF' + long);
      const denied = await read();
      registerTrustedUserAttachment(path);
      const complete = (await read())?.manuscriptText === long;
      const gb = Buffer.from('b5dad2bbd5c2202f20cbd5b0d790308130', 'hex');
      writeFileSync(path, gb);
      const legacy = (await read())?.manuscriptText;
      const unchanged = readFileSync(path).equals(gb);
      const readBytes = async bytes => {
        writeFileSync(path, bytes);
        return read();
      };
      const shortGbk = await readBytes(Buffer.from('d6d0', 'hex'));
      const mixed = await readBytes(Buffer.concat([
        Buffer.from('Chapter 1: '), Buffer.from('d6d0cec490308130', 'hex'), Buffer.from(' / END'),
      ]));
      const utf8 = Buffer.from('你好世界，这是正文。'.repeat(30));
      const appended = await readBytes(Buffer.concat([utf8, Buffer.from([0x80])]));
      const truncated = await readBytes(utf8.subarray(0, -1));
      writeFileSync(path, Buffer.from([0x81]));
      const invalid = await read();
      truncateSync(path, 20 * 1024 * 1024 + 1);
      const large = await read();
      truncateSync(path, 51 * 1024 * 1024);
      const huge = await read();
      const word = path + '.docx';
      writeFileSync(word, 'word'); registerTrustedUserAttachment(word);
      const unsupported = await read(word);
      console.log('IMPORT=' + JSON.stringify({ filters, denied, complete, legacy, unchanged, shortGbk, mixed, appended, truncated, invalid, large, huge, unsupported }));
    `)
    expect(result.filters[0][0]).toEqual(['*'])
    expect(result.filters[1]).toEqual([['md', 'txt']])
    expect(result.denied).toEqual({ error: 'read' })
    expect(result.complete).toBe(true)
    expect(result.legacy).toBe('第一章 / 苏白𐀀')
    expect(result.unchanged).toBe(true)
    expect(result.shortGbk).toEqual({ manuscriptText: '中' })
    expect(result.mixed).toEqual({ manuscriptText: 'Chapter 1: 中文𐀀 / END' })
    expect(result.appended).toEqual({ error: 'encoding' })
    expect(result.truncated).toEqual({ error: 'encoding' })
    expect(result.invalid).toEqual({ error: 'encoding' })
    expect(result.large).toEqual({ error: 'tooLarge' })
    expect(result.huge).toEqual({ error: 'tooLarge' })
    expect(result.unsupported).toEqual({ error: 'unsupported' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
