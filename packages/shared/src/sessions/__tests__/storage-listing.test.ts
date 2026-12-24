// input: Temporary workspaces with persisted session JSONL files
// output: Listing parity, recovery safety, and a budget for redundant filesystem checks
// pos: Guards startup session listing at the filesystem and Project boundaries

import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSessionHeader, readSessionHeaderAsync } from '../jsonl.ts';
import { createSession, deleteSession, getSessionFilePath, listSessions, listSessionsAsync, loadSession, recoverSessionFile, setSessionFileReplacementActive } from '../storage.ts';

let workspaceRoot: string | undefined;
let otherWorkspaceRoot: string | undefined;
let externalRoot: string | undefined;

afterEach(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true });
  if (otherWorkspaceRoot) rmSync(otherWorkspaceRoot, { recursive: true, force: true });
  if (externalRoot) rmSync(externalRoot, { recursive: true, force: true });
  workspaceRoot = undefined;
  otherWorkspaceRoot = undefined;
  externalRoot = undefined;
});

describe('session storage listing', () => {
  it('does not repeatedly canonicalize absent recovery candidates while listing clean sessions', async () => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'session-listing-io-'));
    for (let index = 0; index < 64; index++) {
      const id = `session-${String(index).padStart(2, '0')}`;
      const directory = join(workspaceRoot, '.craft-agent', 'sessions', id);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'session.jsonl'), JSON.stringify({
        id, workspaceRootPath: workspaceRoot, createdAt: 1, lastUsedAt: index,
        messageCount: 0,
      }) + '\n');
    }
    const canonicalize = spyOn(fs, 'realpathSync');
    try {
      const sessions = await listSessionsAsync(workspaceRoot);
      expect(sessions.map(session => session.id)).toEqual(
        Array.from({ length: 64 }, (_, index) => `session-${String(63 - index).padStart(2, '0')}`),
      );
      // One recovery guard and one plan-directory guard per Session, plus root discovery.
      expect(canonicalize.mock.calls.filter(([path]) => path === workspaceRoot).length).toBeLessThanOrEqual(64 * 2 + 2);
    } finally {
      canonicalize.mockRestore();
    }
  });

  it('returns the same metadata through the non-blocking startup path', async () => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'session-listing-'));
    await createSession(workspaceRoot, { name: 'first' });
    await createSession(workspaceRoot, { name: 'second' });

    expect(await listSessionsAsync(workspaceRoot)).toEqual(listSessions(workspaceRoot));
  });

  it.each(['newline', 'EOF'])('lists a multi-chunk UTF-8 header ending at %s', async (ending) => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'session-listing-large-'));
    const { id } = await createSession(workspaceRoot, { name: 'large' });
    const file = getSessionFilePath(workspaceRoot, id);
    const original = readSessionHeader(file)!;
    expect(original).toMatchObject({ id, name: 'large' });
    expect(await readSessionHeaderAsync(file)).toEqual(original);
    const header = {
      ...original,
      pendingPlanExecution: {
        planPath: 'plan.md',
        awaitingCompaction: true,
        draftInputSnapshot: '草稿'.repeat(3500),
      },
      transferredSessionSummary: '摘要',
    };
    const line = JSON.stringify(header);
    expect(Buffer.byteLength(line)).toBeGreaterThan(20 * 1024);
    writeFileSync(file, ending === 'EOF' ? line : line + '\n{"type":"user","content":"hello"}\n');

    const expected = [{ id, name: 'large', transferredSessionSummary: '摘要' }];
    expect(listSessions(workspaceRoot)).toMatchObject(expected);
    expect(await listSessionsAsync(workspaceRoot)).toMatchObject(expected);
    expect(readSessionHeader(file)).toEqual(header);
    expect(await readSessionHeaderAsync(file)).toEqual(header);
  });

  it.each(['.tmp', '.bak'])('rejects dangling %s symlinks on direct recovery while skipping only that session during listing', async (suffix) => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'session-listing-link-'));
    const healthy = await createSession(workspaceRoot, { name: 'healthy' });
    const compromised = await createSession(workspaceRoot, { name: 'compromised' });
    const file = getSessionFilePath(workspaceRoot, compromised.id);
    symlinkSync(join(workspaceRoot, 'missing-file'), file + suffix);

    expect(() => recoverSessionFile(file, workspaceRoot!)).toThrow(/symbolic link/);
    expect(() => loadSession(workspaceRoot!, compromised.id)).toThrow(/symbolic link/);
    expect((await listSessionsAsync(workspaceRoot)).map(session => session.id)).toEqual([healthy.id]);
    expect(listSessions(workspaceRoot).map(session => session.id)).toEqual([healthy.id]);
  });

  it('skips a session whose session.jsonl is a symlink without hiding sibling sessions', async () => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'session-listing-jsonl-link-'));
    externalRoot = mkdtempSync(join(tmpdir(), 'session-listing-jsonl-external-'));
    const healthy = await createSession(workspaceRoot, { name: 'healthy' });
    const externalJsonl = join(externalRoot, 'session.jsonl');
    writeFileSync(externalJsonl, JSON.stringify({
      id: 'symlinked',
      workspaceRootPath: workspaceRoot,
      createdAt: 1,
      lastUsedAt: 2,
      messageCount: 1,
    }) + '\n');
    const symlinkSessionDir = join(workspaceRoot, '.craft-agent', 'sessions', 'symlinked');
    mkdirSync(symlinkSessionDir, { recursive: true });
    symlinkSync(externalJsonl, join(symlinkSessionDir, 'session.jsonl'));

    expect(() => loadSession(workspaceRoot!, 'symlinked')).toThrow(/symbolic link/);
    expect((await listSessionsAsync(workspaceRoot)).map(session => session.id)).toEqual([healthy.id]);
    expect(listSessions(workspaceRoot).map(session => session.id)).toEqual([healthy.id]);
  });

  it('retries transient EBUSY recovery failures during listing instead of dropping the session', async () => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'session-listing-busy-retry-'));
    const created = await createSession(workspaceRoot, { name: 'recovered-after-busy' });
    const file = getSessionFilePath(workspaceRoot, created.id);
    // Simulate an interrupted atomic write where only the committed backup exists
    // and promotion temporarily hits EBUSY before succeeding.
    renameSync(file, file + '.bak');

    const originalRename = fs.renameSync;
    let busyFailures = 0;
    const renameSpy = spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (String(from) === file + '.bak' && busyFailures < 2) {
        busyFailures += 1;
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return originalRename(from, to);
    }) as typeof fs.renameSync);

    try {
      const listedAsync = await listSessionsAsync(workspaceRoot);
      expect(busyFailures).toBe(2);
      expect(listedAsync.map(session => session.id)).toEqual([created.id]);
      expect(existsSync(file)).toBe(true);

      // Verify synchronous listing retries transient EBUSY recovery too.
      originalRename(file, file + '.bak');
      busyFailures = 0;
      const listedSync = listSessions(workspaceRoot);
      expect(busyFailures).toBe(2);
      expect(listedSync.map(session => session.id)).toEqual([created.id]);
      expect(existsSync(file)).toBe(true);
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('lists the committed backup during an active replacement without promoting a partial temp file', async () => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'session-listing-replacement-'));
    const created = await createSession(workspaceRoot, { name: 'committed' });
    const file = getSessionFilePath(workspaceRoot, created.id);
    renameSync(file, file + '.bak');
    writeFileSync(file + '.tmp', '{"id":');
    setSessionFileReplacementActive(file, true);
    try {
      expect(await listSessionsAsync(workspaceRoot)).toMatchObject([{ id: created.id, name: 'committed' }]);
      expect(existsSync(file)).toBe(false);
      expect(existsSync(file + '.bak')).toBe(true);
    } finally {
      setSessionFileReplacementActive(file, false);
    }
  });

  it('generates host-wide unique ids across Project roots', async () => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'session-listing-a-'));
    otherWorkspaceRoot = mkdtempSync(join(tmpdir(), 'session-listing-b-'));

    const [first, second] = await Promise.all([
      createSession(workspaceRoot, { name: 'first' }),
      createSession(otherWorkspaceRoot, { name: 'second' }),
    ]);

    expect(first.id).not.toBe(second.id);
  });

  it('persists pin state independently from the automation-facing flag state', async () => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'session-pinned-'));
    const created = await createSession(workspaceRoot, { isPinned: true, isFlagged: false });

    const restored = loadSession(workspaceRoot, created.id);
    expect(restored?.isPinned).toBe(true);
    expect(restored?.isFlagged).toBe(false);
  });

  it('refuses to delete through a Project sessions-directory symlink', () => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'session-delete-symlink-'));
    externalRoot = mkdtempSync(join(tmpdir(), 'session-delete-external-'));
    const externalSession = join(externalRoot, 'session-1');
    const sentinel = join(externalSession, 'keep.txt');
    mkdirSync(join(workspaceRoot, '.craft-agent'), { recursive: true });
    mkdirSync(externalSession, { recursive: true });
    writeFileSync(sentinel, 'keep');
    symlinkSync(
      externalRoot,
      join(workspaceRoot, '.craft-agent', 'sessions'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    expect(deleteSession(workspaceRoot, 'session-1')).toBe(false);
    expect(existsSync(sentinel)).toBe(true);
  });
});
