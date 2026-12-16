// input: Legacy and unsafe Project registrations plus healthy Session history
// output: Safe identity upgrade and per-Project failure without cross-Project history loss
// pos: Regression coverage for sharded Session discovery health

import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const SESSION_MANAGER_MODULE_PATH = pathToFileURL(join(import.meta.dir, 'SessionManager.ts')).href
const SERVER_BOOTSTRAP_MODULE_PATH = pathToFileURL(join(import.meta.dir, '..', 'bootstrap', 'headless-start.ts')).href

function writeProjectConfig(rootPath: string, id: string): void {
  mkdirSync(join(rootPath, '.craft-agent'), { recursive: true })
  writeFileSync(join(rootPath, '.craft-agent', 'config.json'), JSON.stringify({
    id, name: id, slug: id, createdAt: 1, updatedAt: 1,
  }))
}

describe('Project Session initialization isolation', () => {
  it('keeps Session history indexed while an authorized external cwd is offline', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-session-offline-cwd-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    const missingCwd = join(parent, 'offline-cwd')
    writeProjectConfig(projectRoot, 'directory-project')
    const canonicalProjectRoot = realpathSync(projectRoot)
    const canonicalMissingCwd = join(realpathSync(parent), 'offline-cwd')
    for (const [id, workingDirectory] of [
      ['session-good', undefined],
      ['session-offline', missingCwd],
    ] as const) {
      const sessionDir = join(projectRoot, '.craft-agent', 'sessions', id)
      mkdirSync(sessionDir, { recursive: true })
      writeFileSync(join(sessionDir, 'session.jsonl'), `${JSON.stringify({
        id, createdAt: 1, lastUsedAt: 1, messageCount: 0, workingDirectory,
        workspaceRootPath: projectRoot,
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
      })}\n`)
    }
    mkdirSync(configDir)
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [{
        id: 'project-id', name: 'Project', slug: 'project', rootPath: canonicalProjectRoot,
        createdAt: 1, directoryConfigId: 'directory-project',
        grantedWorkingDirectoryRoots: [canonicalMissingCwd],
      }],
      activeWorkspaceId: 'project-id', activeSessionId: null,
    }))

    try {
      const run = Bun.spawnSync([
        process.execPath,
        '--eval',
        `
          import { listSessions } from '@craft-agent/shared/sessions';
          import { SessionManager } from '${SESSION_MANAGER_MODULE_PATH}';
          const storedIds = listSessions(${JSON.stringify(projectRoot)}).map(session => session.id).sort();
          const manager = new SessionManager();
          await manager.persistence.loadSessionsFromDisk();
          let initError;
          try { await manager.waitForInit('project-id'); } catch (error) { initError = error.message; }
          console.log('OFFLINE_CWD_RESULT=' + JSON.stringify({
            initError,
            storedIds,
            sessions: manager.getSessions('project-id')
              .map(session => ({ id: session.id, workingDirectory: session.workingDirectory }))
              .sort((left, right) => left.id.localeCompare(right.id)),
          }));
          manager.cleanup();
        `,
      ], {
        env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      if (run.exitCode !== 0) throw new Error(run.stderr.toString())
      const match = run.stdout.toString().match(/OFFLINE_CWD_RESULT=(\{.*\})/)
      if (!match) throw new Error(`Missing offline cwd result:\n${run.stdout.toString()}`)
      expect(JSON.parse(match[1])).toEqual({
        storedIds: ['session-good', 'session-offline'],
        sessions: [
          { id: 'session-good', workingDirectory: canonicalProjectRoot },
          { id: 'session-offline', workingDirectory: canonicalMissingCwd },
        ],
      })
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('keeps a healthy Project available when another Session store is unsafe', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-session-init-'))
    const configDir = join(parent, 'host')
    const badRoot = join(parent, 'bad')
    const goodRoot = join(parent, 'good')
    const outsideSessions = join(parent, 'outside-sessions')
    writeProjectConfig(badRoot, 'directory-bad')
    writeProjectConfig(goodRoot, 'directory-good')
    const canonicalBadRoot = realpathSync(badRoot)
    const canonicalGoodRoot = realpathSync(goodRoot)
    mkdirSync(outsideSessions)
    symlinkSync(outsideSessions, join(badRoot, '.craft-agent', 'sessions'), 'dir')
    const goodSessionDir = join(goodRoot, '.craft-agent', 'sessions', 'session-good')
    mkdirSync(goodSessionDir, { recursive: true })
    writeFileSync(join(goodSessionDir, 'session.jsonl'), `${JSON.stringify({
      id: 'session-good', createdAt: 1, lastUsedAt: 1, messageCount: 0,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    })}\n`)
    mkdirSync(configDir)
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [
        { id: 'project-bad', name: 'Bad', slug: 'bad', rootPath: canonicalBadRoot, createdAt: 1, directoryConfigId: 'directory-bad' },
        { id: 'project-good', name: 'Good', slug: 'good', rootPath: canonicalGoodRoot, createdAt: 1, directoryConfigId: 'directory-good' },
      ],
      activeWorkspaceId: 'project-bad', activeSessionId: null,
    }))

    try {
      const run = Bun.spawnSync([
        process.execPath,
        '--eval',
        `
          import { SessionManager } from '${SESSION_MANAGER_MODULE_PATH}';
          const manager = new SessionManager();
          await manager.persistence.loadSessionsFromDisk();
          let badError;
          try { await manager.waitForInit('project-bad'); } catch (error) { badError = error.message; }
          await manager.waitForInit('project-good');
          console.log('INIT_RESULT=' + JSON.stringify({
            badError,
            goodIds: manager.getSessions('project-good').map(session => session.id),
          }));
          manager.cleanup();
        `,
      ], {
        env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      if (run.exitCode !== 0) throw new Error(run.stderr.toString())
      const match = run.stdout.toString().match(/INIT_RESULT=(\{.*\})/)
      if (!match) throw new Error(`Missing init result:\n${run.stdout.toString()}`)
      const result = JSON.parse(match[1])
      expect(result.badError).toContain('symbolic link')
      expect(result.goodIds).toEqual(['session-good'])
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('upgrades v0.17 Project identities without coupling healthy Projects to unsafe state or Sessions', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-state-init-'))
    const configDir = join(parent, 'host')
    const stateBadRoot = join(parent, 'state-bad')
    const sessionBadRoot = join(parent, 'session-bad')
    const rootConfigOnlyRoot = join(parent, 'root-config-only')
    const goodRoot = join(parent, 'good')
    const externalCwd = join(parent, 'external-cwd')
    const outsideState = join(parent, 'outside-state')
    const outsideSessions = join(parent, 'outside-sessions')
    mkdirSync(stateBadRoot)
    mkdirSync(outsideState)
    writeFileSync(join(outsideState, 'config.json'), JSON.stringify({
      id: 'directory-state-bad', name: 'State Bad', slug: 'state-bad', createdAt: 1, updatedAt: 1,
    }))
    symlinkSync(outsideState, join(stateBadRoot, '.craft-agent'), 'dir')
    writeProjectConfig(sessionBadRoot, 'directory-session-bad')
    mkdirSync(outsideSessions)
    writeFileSync(join(outsideSessions, 'keep.txt'), 'keep')
    symlinkSync(outsideSessions, join(sessionBadRoot, '.craft-agent', 'sessions'), 'dir')
    mkdirSync(rootConfigOnlyRoot)
    writeFileSync(join(rootConfigOnlyRoot, 'config.json'), JSON.stringify({
      id: 'directory-root-only', name: 'Root Only', slug: 'root-only', createdAt: 1, updatedAt: 1,
    }))
    writeProjectConfig(goodRoot, 'directory-good')
    mkdirSync(externalCwd)
    const canonicalExternalCwd = realpathSync(externalCwd)
    const goodSessionDir = join(goodRoot, '.craft-agent', 'sessions', 'session-good')
    mkdirSync(goodSessionDir, { recursive: true })
    writeFileSync(join(goodSessionDir, 'session.jsonl'), `${JSON.stringify({
      id: 'session-good', createdAt: 1, lastUsedAt: 1, messageCount: 0,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    })}\n`)
    mkdirSync(configDir)
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [
        { id: 'project-state-bad', name: 'State Bad', slug: 'state-bad', rootPath: stateBadRoot, createdAt: 1 },
        { id: 'project-session-bad', name: 'Session Bad', slug: 'session-bad', rootPath: sessionBadRoot, createdAt: 1 },
        { id: 'project-root-only', name: 'Root Only', slug: 'root-only', rootPath: rootConfigOnlyRoot, createdAt: 1 },
        { id: 'project-good', name: 'Good', slug: 'good', rootPath: goodRoot, createdAt: 1 },
      ],
      activeWorkspaceId: 'project-session-bad', activeSessionId: null,
    }))

    try {
      const run = Bun.spawnSync([
        process.execPath,
        '--eval',
        `
          import { randomBytes } from 'node:crypto';
          import { bootstrapServer } from '${SERVER_BOOTSTRAP_MODULE_PATH}';
          import { SessionManager } from '${SESSION_MANAGER_MODULE_PATH}';
          import { grantWorkspaceWorkingDirectory } from '@craft-agent/shared/workspaces';
          const manager = new SessionManager();
          manager.reinitializeAuth = async () => {};
          manager.setupConfigWatcher = () => {};
          const instance = await bootstrapServer({
            serverToken: randomBytes(32).toString('hex'),
            rpcHost: '127.0.0.1',
            rpcPort: 0,
            createSessionManager: () => manager,
            createHandlerDeps: () => ({}),
            registerAllRpcHandlers: () => {},
            initializeSessionManager: current => current.initialize(),
            setSessionEventSink: () => {},
            initModelRefreshService: () => ({ startAll() {}, stopAll() {} }),
            cleanupSessionManager: current => current.cleanup(),
          });
          let sessionBadError;
          try { await manager.waitForInit('project-session-bad'); } catch (error) { sessionBadError = error.message; }
          await manager.waitForInit('project-good');
          const goodIds = manager.getSessions('project-good').map(session => session.id);
          let ungrantedCwdError;
          try {
            await manager.createSession('project-good', { workingDirectory: ${JSON.stringify(externalCwd)} });
          } catch (error) {
            ungrantedCwdError = error.message;
          }
          grantWorkspaceWorkingDirectory('project-good', ${JSON.stringify(externalCwd)});
          const externalCwdSession = await manager.createSession('project-good', {
            workingDirectory: ${JSON.stringify(externalCwd)},
          });
          const workspaces = manager.getWorkspaces();
          console.log('STATE_RESULT=' + JSON.stringify({
            stateBad: workspaces.find(workspace => workspace.id === 'project-state-bad'),
            sessionBad: workspaces.find(workspace => workspace.id === 'project-session-bad'),
            rootOnly: workspaces.find(workspace => workspace.id === 'project-root-only'),
            sessionBadError,
            good: workspaces.find(workspace => workspace.id === 'project-good'),
            goodIds,
            ungrantedCwdError,
            externalCwd: externalCwdSession.workingDirectory,
          }));
          await instance.stop();
        `,
      ], {
        env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
        stdout: 'pipe', stderr: 'pipe',
      })
      if (run.exitCode !== 0) throw new Error(run.stderr.toString())
      const match = run.stdout.toString().match(/STATE_RESULT=(\{.*\})/)
      if (!match) throw new Error(`Missing state result:\n${run.stdout.toString()}`)
      const result = JSON.parse(match[1])
      expect(result).toMatchObject({
        sessionBad: { directoryConfigId: 'directory-session-bad' },
        good: { directoryConfigId: 'directory-good' },
        goodIds: ['session-good'],
        ungrantedCwdError: 'Working directory is not authorized for this Project. Select the folder again.',
        externalCwd: canonicalExternalCwd,
      })
      expect(result.sessionBadError).toContain('symbolic link')
      expect(result.stateBad.directoryConfigId).toBeUndefined()
      const stored = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'))
      expect(stored.workspaces.find((workspace: { id: string }) => workspace.id === 'project-state-bad').directoryConfigId)
        .toBeUndefined()
      expect(stored.workspaces.find((workspace: { id: string }) => workspace.id === 'project-session-bad').directoryConfigId)
        .toBe('directory-session-bad')
      expect(stored.workspaces.find((workspace: { id: string }) => workspace.id === 'project-root-only').directoryConfigId)
        .toBeUndefined()
      expect(stored.workspaces.find((workspace: { id: string }) => workspace.id === 'project-good').directoryConfigId)
        .toBe('directory-good')
      expect(stored.migrationsApplied).toBeUndefined()
      expect(stored.workspaces.find((workspace: { id: string }) => workspace.id === 'project-good').grantedWorkingDirectoryRoots)
        .toEqual([canonicalExternalCwd])
      expect(readFileSync(join(outsideState, 'config.json'), 'utf8')).toContain('directory-state-bad')
      expect(readFileSync(join(outsideSessions, 'keep.txt'), 'utf8')).toBe('keep')
      expect(existsSync(join(rootConfigOnlyRoot, '.craft-agent'))).toBeFalse()
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('loads project sessions when workspace.rootPath goes through a directory junction', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-session-junction-'))
    const configDir = join(parent, 'host')
    const oneDriveDocs = join(parent, 'OneDrive', 'Documents')
    const realProjectRoot = join(oneDriveDocs, 'Novel')
    const logicalDocs = join(parent, 'Documents')
    const logicalProjectRoot = join(logicalDocs, 'Novel')
    writeProjectConfig(realProjectRoot, 'directory-novel')
    symlinkSync(oneDriveDocs, logicalDocs, process.platform === 'win32' ? 'junction' : 'dir')
    for (const [id, workingDirectory] of [
      ['s1', undefined],
      ['s2', logicalProjectRoot],
    ] as const) {
      const sessionDir = join(realProjectRoot, '.craft-agent', 'sessions', id)
      mkdirSync(sessionDir, { recursive: true })
      writeFileSync(join(sessionDir, 'session.jsonl'), `${JSON.stringify({
        id, createdAt: 1, lastUsedAt: 2, messageCount: 1, workingDirectory,
        workspaceRootPath: logicalProjectRoot,
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
      })}\n`)
    }
    mkdirSync(configDir)
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [{
        id: 'project-novel', name: 'Novel', slug: 'novel', rootPath: logicalProjectRoot,
        createdAt: 1, directoryConfigId: 'directory-novel', grantedWorkingDirectoryRoots: [],
      }],
      activeWorkspaceId: 'project-novel', activeSessionId: null,
    }))

    try {
      const run = Bun.spawnSync([
        process.execPath,
        '--eval',
        `
          import { SessionManager } from '${SESSION_MANAGER_MODULE_PATH}';
          const manager = new SessionManager();
          await manager.persistence.loadSessionsFromDisk();
          await manager.waitForInit('project-novel');
          console.log('JUNCTION_RESULT=' + JSON.stringify({
            ids: manager.getSessions('project-novel').map(session => session.id).sort(),
          }));
          manager.cleanup();
        `,
      ], {
        env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
        stdout: 'pipe', stderr: 'pipe',
      })
      if (run.exitCode !== 0) throw new Error(run.stderr.toString())
      const match = run.stdout.toString().match(/JUNCTION_RESULT=(\{.*\})/)
      if (!match) throw new Error(`Missing junction result:\n${run.stdout.toString()}`)
      expect(JSON.parse(match[1])).toEqual({ ids: ['s1', 's2'] })
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('skips only bad individual sessions (unauthorized cwd or symlink) in both Project and Free Conversation workspaces', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-session-per-entry-isolation-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    const outsideDir = join(parent, 'outside')
    const freeRoot = join(configDir, 'runtime', 'free')
    writeProjectConfig(projectRoot, 'directory-project')
    mkdirSync(outsideDir, { recursive: true })
    const canonicalProjectRoot = realpathSync(projectRoot)
    const externalJsonl = join(outsideDir, 'stolen.jsonl')
    writeFileSync(externalJsonl, `${JSON.stringify({
      id: 'bad-symlink', createdAt: 1, lastUsedAt: 3, messageCount: 1,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    })}\n`)

    // Project sessions: two healthy, one unauthorized cwd, one symlinked session.jsonl
    for (const [id, workingDirectory] of [
      ['proj-good-1', undefined],
      ['proj-good-2', canonicalProjectRoot],
      ['proj-bad-cwd', outsideDir],
    ] as const) {
      const dir = join(projectRoot, '.craft-agent', 'sessions', id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'session.jsonl'), `${JSON.stringify({
        id, createdAt: 1, lastUsedAt: 2, messageCount: 1, workingDirectory,
        workspaceRootPath: canonicalProjectRoot,
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
      })}\n`)
    }
    const projSymlinkDir = join(projectRoot, '.craft-agent', 'sessions', 'proj-bad-link')
    mkdirSync(projSymlinkDir, { recursive: true })
    symlinkSync(externalJsonl, join(projSymlinkDir, 'session.jsonl'))

    // Free Conversation sessions: one healthy, one symlinked session.jsonl
    const freeGoodDir = join(freeRoot, '.craft-agent', 'sessions', 'free-good')
    mkdirSync(freeGoodDir, { recursive: true })
    writeFileSync(join(freeGoodDir, 'session.jsonl'), `${JSON.stringify({
      id: 'free-good', createdAt: 1, lastUsedAt: 2, messageCount: 1,
      workspaceRootPath: freeRoot,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    })}\n`)
    const freeSymlinkDir = join(freeRoot, '.craft-agent', 'sessions', 'free-bad-link')
    mkdirSync(freeSymlinkDir, { recursive: true })
    symlinkSync(externalJsonl, join(freeSymlinkDir, 'session.jsonl'))

    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [{
        id: 'project-1', name: 'Project', slug: 'project', rootPath: canonicalProjectRoot,
        createdAt: 1, directoryConfigId: 'directory-project', grantedWorkingDirectoryRoots: [],
      }],
      activeWorkspaceId: 'project-1', activeSessionId: null,
    }))

    try {
      const run = Bun.spawnSync([
        process.execPath,
        '--eval',
        `
          import { FREE_CONVERSATION_WORKSPACE_ID } from '@craft-agent/shared/protocol';
          import { SessionManager } from '${SESSION_MANAGER_MODULE_PATH}';
          const manager = new SessionManager();
          await manager.persistence.loadSessionsFromDisk();
          await manager.waitForInit('project-1');
          await manager.waitForInit(FREE_CONVERSATION_WORKSPACE_ID);
          console.log('PER_SESSION_RESULT=' + JSON.stringify({
            projectIds: manager.getSessions('project-1').map(session => session.id).sort(),
            freeIds: manager.getSessions(FREE_CONVERSATION_WORKSPACE_ID).map(session => session.id).sort(),
          }));
          manager.cleanup();
        `,
      ], {
        env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
        stdout: 'pipe', stderr: 'pipe',
      })
      if (run.exitCode !== 0) throw new Error(run.stderr.toString())
      const match = run.stdout.toString().match(/PER_SESSION_RESULT=(\{.*\})/)
      if (!match) throw new Error(`Missing per-session result:\n${run.stdout.toString()}`)
      expect(JSON.parse(match[1])).toEqual({
        projectIds: ['proj-good-1', 'proj-good-2'],
        freeIds: ['free-good'],
      })
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('isolates a dangling Free junction during deferred startup and allows Project history and creation', () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), 'storyflow-free-offline-')))
    const configDir = join(parent, 'host')
    const project = join(parent, 'project')
    const root = join(configDir, 'runtime', 'free')
    const target = join(parent, 'offline')
    try {
      writeProjectConfig(project, 'directory-project')
      const history = join(project, '.craft-agent', 'sessions', 'history')
      mkdirSync(history, { recursive: true })
      writeFileSync(join(history, 'session.jsonl'), JSON.stringify({
        id: 'history', createdAt: 1, lastUsedAt: 1, messageCount: 0, workspaceRootPath: project,
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
      }) + '\n')
      mkdirSync(join(configDir, 'runtime'), { recursive: true })
      mkdirSync(target)
      symlinkSync(target, root, process.platform === 'win32' ? 'junction' : 'dir')
      rmSync(target, { recursive: true })
      writeFileSync(join(configDir, 'config.json'), JSON.stringify({
        workspaces: [{ id: 'project', name: 'Project', slug: 'project', rootPath: project, createdAt: 1, directoryConfigId: 'directory-project' }],
        activeWorkspaceId: 'project', activeSessionId: null,
      }))
      const run = Bun.spawnSync([process.execPath, '--eval', `
        import assert from 'node:assert/strict'
        import { randomBytes } from 'node:crypto'
        import { FREE_CONVERSATION_WORKSPACE_ID as free } from '@craft-agent/shared/protocol'
        import { bootstrapServer } from '${SERVER_BOOTSTRAP_MODULE_PATH}'
        import { SessionManager } from '${SESSION_MANAGER_MODULE_PATH}'
        const manager = new SessionManager()
        manager.reinitializeAuth = async () => {}
        const instance = await bootstrapServer({
          serverToken: randomBytes(32).toString('hex'), rpcHost: '127.0.0.1', rpcPort: 0,
          deferRuntimeInitialization: true, createSessionManager: () => manager,
          createHandlerDeps: () => ({}), registerAllRpcHandlers() {},
          initializeSessionManager: current => current.initialize(), setSessionEventSink() {},
          initModelRefreshService: () => ({ startAll() {}, stopAll() {} }),
          cleanupSessionManager: current => current.cleanup(),
        })
        const failed = assert.rejects(manager.waitForInit(free))
        await instance.startRuntime()
        await failed
        await manager.waitForInit()
        await manager.waitForInit('project')
        await assert.rejects(manager.waitForInit(free))
        assert.deepEqual(manager.getSessions('project').map(s => s.id), ['history'])
        assert.ok((await manager.createSession('project')).id)
        await instance.stop()
      `], { env: { ...process.env, CRAFT_CONFIG_DIR: configDir }, stdout: 'pipe', stderr: 'pipe' })
      if (run.exitCode !== 0) throw new Error(run.stderr.toString())
      expect(existsSync(target)).toBeFalse()
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('still loads history and broadcasts sessions:indexReady when boot auth fails during deferred startup', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-session-boot-auth-fail-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    const freeRoot = join(configDir, 'runtime', 'free')
    writeProjectConfig(projectRoot, 'directory-project')
    const canonicalProjectRoot = realpathSync(projectRoot)
    const projSessionDir = join(projectRoot, '.craft-agent', 'sessions', 'proj-history')
    mkdirSync(projSessionDir, { recursive: true })
    writeFileSync(join(projSessionDir, 'session.jsonl'), `${JSON.stringify({
      id: 'proj-history', createdAt: 1, lastUsedAt: 2, messageCount: 2,
      workspaceRootPath: canonicalProjectRoot,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    })}\n`)
    const freeSessionDir = join(freeRoot, '.craft-agent', 'sessions', 'free-history')
    mkdirSync(freeSessionDir, { recursive: true })
    writeFileSync(join(freeSessionDir, 'session.jsonl'), `${JSON.stringify({
      id: 'free-history', createdAt: 1, lastUsedAt: 2, messageCount: 2,
      workspaceRootPath: freeRoot,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    })}\n`)
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [{
        id: 'project-1', name: 'Project', slug: 'project', rootPath: canonicalProjectRoot,
        createdAt: 1, directoryConfigId: 'directory-project', grantedWorkingDirectoryRoots: [],
      }],
      activeWorkspaceId: 'project-1', activeSessionId: null,
    }))

    try {
      const run = Bun.spawnSync([
        process.execPath,
        '--eval',
        `
          import { randomBytes } from 'node:crypto';
          import { FREE_CONVERSATION_WORKSPACE_ID, RPC_CHANNELS } from '@craft-agent/shared/protocol';
          import { bootstrapServer } from '${SERVER_BOOTSTRAP_MODULE_PATH}';
          import { SessionManager } from '${SESSION_MANAGER_MODULE_PATH}';
          const manager = new SessionManager();
          manager.reinitializeAuth = async () => {
            throw new Error('Machine identity unavailable (simulated Windows MachineGuid failure)');
          };
          manager.setupConfigWatcher = () => {};
          const indexReadyEvents = [];
          const instance = await bootstrapServer({
            serverToken: randomBytes(32).toString('hex'),
            rpcHost: '127.0.0.1',
            rpcPort: 0,
            deferRuntimeInitialization: true,
            createSessionManager: () => manager,
            createHandlerDeps: () => ({}),
            registerAllRpcHandlers: () => {},
            initializeSessionManager: current => current.initialize(),
            setSessionEventSink: (current, sink) => {
              current.setEventSink((channel, target, ...args) => {
                if (channel === RPC_CHANNELS.sessions.INDEX_READY) {
                  indexReadyEvents.push({ target, payload: args[0] });
                }
                sink(channel, target, ...args);
              });
            },
            initModelRefreshService: () => ({ startAll() {}, stopAll() {} }),
            cleanupSessionManager: current => current.cleanup(),
          });
          // Before startRuntime(), history is not yet loaded; once deferred startup runs,
          // both workspaces become available and sessions:indexReady broadcasts fire.
          const beforeCount = manager.getSessions('project-1').length;
          await instance.startRuntime();
          await manager.waitForInit('project-1');
          await manager.waitForInit(FREE_CONVERSATION_WORKSPACE_ID);
          console.log('DEFERRED_RESULT=' + JSON.stringify({
            beforeCount,
            projectIds: manager.getSessions('project-1').map(session => session.id),
            freeIds: manager.getSessions(FREE_CONVERSATION_WORKSPACE_ID).map(session => session.id),
            indexReadyWorkspaces: indexReadyEvents.map(event => event.payload?.workspaceId ?? '__all__'),
          }));
          await instance.stop();
        `,
      ], {
        env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
        stdout: 'pipe', stderr: 'pipe',
      })
      if (run.exitCode !== 0) throw new Error(run.stderr.toString())
      const match = run.stdout.toString().match(/DEFERRED_RESULT=(\{.*\})/)
      if (!match) throw new Error(`Missing deferred result:\n${run.stdout.toString()}`)
      const result = JSON.parse(match[1])
      expect(result.beforeCount).toBe(0)
      expect(result.projectIds).toEqual(['proj-history'])
      expect(result.freeIds).toEqual(['free-history'])
      expect(result.indexReadyWorkspaces).toContain('project-1')
      expect(result.indexReadyWorkspaces).toContain('__storyflow_free__')
      expect(result.indexReadyWorkspaces.at(-1)).toBe('__all__')
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })
})
