// input: Isolated Host registries, local Project roots, copied metadata, and Session path fixtures
// output: Regression coverage for Host-only registration, stable identity, conflict rejection, and locator rebasing
// pos: Guards the Product Host boundary between canonical Project IDs and mutable filesystem roots

import { describe, expect, it, spyOn } from 'bun:test'
import * as fs from 'node:fs'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'
import { listSessions, loadSession } from '../../sessions/storage.ts'
import { loadLabelConfig } from '../../labels/storage.ts'
import { downloadStatusIcon, loadStatusConfig } from '../../statuses/storage.ts'
import { rebasePathWithinProjectRoot } from '../paths.ts'
import { getLegacyConflictRelativePath, loadWorkspaceConfig } from '../storage.ts'
import { isWorkspaceRootAvailable, resolveVerifiedWorkspaceWorkingDirectory } from '../project-registry.ts'

const REGISTRY_MODULE_PATH = pathToFileURL(join(import.meta.dir, '..', 'project-registry.ts')).href
const CONFIG_STORAGE_MODULE_PATH = pathToFileURL(join(import.meta.dir, '..', '..', 'config', 'storage.ts')).href
const APPLICATION_CONTEXT_MODULE_PATH = pathToFileURL(join(import.meta.dir, '..', 'application-context.ts')).href

function writeProjectConfig(
  rootPath: string,
  input: { id: string; name: string; workingDirectory?: string },
): void {
  mkdirSync(join(rootPath, '.craft-agent'), { recursive: true })
  writeFileSync(join(rootPath, '.craft-agent', 'config.json'), JSON.stringify({
    id: input.id,
    name: input.name,
    slug: input.name.toLowerCase().replace(/\s+/g, '-'),
    defaults: input.workingDirectory ? { workingDirectory: input.workingDirectory } : {},
    createdAt: 1,
    updatedAt: 1,
  }, null, 2))
}

function writeHostConfig(
  configDir: string,
  workspaces: Array<{
    id: string
    name: string
    rootPath: string
    directoryConfigId?: string
    grantedWorkingDirectoryRoots?: string[]
  }>,
  activeWorkspaceId = workspaces[0]?.id ?? null,
): void {
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'config-defaults.json'), JSON.stringify({
    workspaceDefaults: {
      permissionMode: 'ask',
      cyclablePermissionModes: ['safe', 'ask'],
      localMcpServers: [],
    },
  }))
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    workspaces: workspaces.map(workspace => ({
      ...workspace,
      slug: workspace.name.toLowerCase().replace(/\s+/g, '-'),
      createdAt: 1,
    })),
    activeWorkspaceId,
    activeSessionId: null,
  }, null, 2))
}

function runRegistry(
  configDir: string,
  expression: string,
): { result?: unknown; error?: string } {
  const run = Bun.spawnSync([
    process.execPath,
    '--eval',
    `import * as registry from '${REGISTRY_MODULE_PATH}'; try { console.log(JSON.stringify({ result: ${expression} })) } catch (error) { console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })) }`,
  ], {
    env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
    stdout: 'pipe',
    stderr: 'pipe',
  })

  if (run.exitCode !== 0) {
    throw new Error(`registry subprocess failed\n${run.stderr.toString()}`)
  }
  return JSON.parse(run.stdout.toString())
}

function writeSessionHeader(rootPath: string, sessionId: string, header: Record<string, unknown>): void {
  const sessionDir = join(rootPath, '.craft-agent', 'sessions', sessionId)
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(join(sessionDir, 'session.jsonl'), `${JSON.stringify({
    id: sessionId,
    createdAt: 1,
    lastUsedAt: 1,
    messageCount: 0,
    tokenUsage: {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      contextTokens: 0,
      costUsd: 0,
    },
    ...header,
  })}\n`)
}

describe('Project registry identity and locator', () => {
  it('migrates every safe v0.17 directory identity once', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-identity-migration-'))
    const configDir = join(parent, 'host')
    const firstRoot = join(parent, 'first')
    const secondRoot = join(parent, 'second')
    const externalCwd = join(parent, 'external-cwd')
    writeProjectConfig(firstRoot, { id: 'directory-first', name: 'First', workingDirectory: externalCwd })
    writeProjectConfig(secondRoot, { id: 'directory-second', name: 'Second' })
    writeHostConfig(configDir, [
      { id: 'project-first', name: 'First', rootPath: firstRoot },
      { id: 'project-second', name: 'Second', rootPath: secondRoot },
    ])

    try {
      const first = runRegistry(configDir, 'await registry.migrateLegacyLocalProjectDirectoryIdentities()')
      expect(first.result).toMatchObject({
        applied: true,
        restoredProjectIds: ['project-first', 'project-second'],
        unresolvedProjects: [],
      })
      const migrated = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'))
      expect(migrated.workspaces.map((workspace: { directoryConfigId?: string }) => workspace.directoryConfigId))
        .toEqual(['directory-first', 'directory-second'])
      expect(migrated.workspaces.map((workspace: { grantedWorkingDirectoryRoots?: string[] }) => workspace.grantedWorkingDirectoryRoots))
        .toEqual([[join(realpathSync(parent), 'external-cwd')], []])
      expect(migrated.migrationsApplied).toBeUndefined()

      writeProjectConfig(firstRoot, { id: 'directory-replaced', name: 'Replaced' })
      const second = runRegistry(configDir, 'await registry.migrateLegacyLocalProjectDirectoryIdentities()')
      expect(second.result).toEqual({
        applied: false,
        restoredProjectIds: [],
        unresolvedProjects: [],
      })
      expect(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).workspaces[0].directoryConfigId)
        .toBe('directory-first')
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('canonicalizes the v0.17 locator without trusting ordinary root Sessions for cwd grants', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-cwd-migration-boundary-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    const projectAlias = join(parent, 'project-alias')
    const trustedCwd = join(parent, 'trusted-cwd')
    const ordinarySessionDir = join(projectRoot, 'sessions', 'ordinary-session')
    writeProjectConfig(projectRoot, { id: 'directory-project', name: 'Project' })
    writeSessionHeader(projectRoot, 'canonical-session', {
      workspaceRootPath: projectRoot,
      workingDirectory: trustedCwd,
    })
    mkdirSync(ordinarySessionDir, { recursive: true })
    writeFileSync(join(ordinarySessionDir, 'session.jsonl'), `${JSON.stringify({
      id: 'ordinary-session',
      workspaceRootPath: projectRoot,
      workingDirectory: parent,
      createdAt: 1,
      lastUsedAt: 1,
      messageCount: 0,
    })}\n`)
    symlinkSync(projectRoot, projectAlias, 'dir')
    writeHostConfig(configDir, [{
      id: 'project-id', name: 'Project', rootPath: projectAlias,
    }])

    try {
      const response = runRegistry(
        configDir,
        'await registry.migrateLegacyLocalProjectDirectoryIdentities()',
      )
      expect(response.error).toBeUndefined()
      expect(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).workspaces[0])
        .toMatchObject({
          rootPath: realpathSync(projectRoot),
          grantedWorkingDirectoryRoots: [join(realpathSync(parent), 'trusted-cwd')],
        })
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('canonicalizes a schema-complete Host locator only once', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-schema-complete-alias-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    const projectAlias = join(parent, 'project-alias')
    writeProjectConfig(projectRoot, { id: 'directory-project', name: 'Project' })
    symlinkSync(projectRoot, projectAlias, 'dir')
    writeHostConfig(configDir, [{
      id: 'project-id',
      name: 'Project',
      rootPath: projectAlias,
      directoryConfigId: 'directory-project',
      grantedWorkingDirectoryRoots: [],
    }])

    try {
      const first = runRegistry(configDir, 'await registry.migrateLegacyLocalProjectDirectoryIdentities()')
      expect(first.result).toMatchObject({ applied: true, unresolvedProjects: [] })
      expect(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).workspaces[0].rootPath)
        .toBe(realpathSync(projectRoot))

      const second = runRegistry(configDir, 'await registry.migrateLegacyLocalProjectDirectoryIdentities()')
      expect(second.result).toEqual({
        applied: false,
        restoredProjectIds: [],
        unresolvedProjects: [],
      })
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('retries only unresolved v0.17 Projects instead of globally completing migration', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-identity-retry-'))
    const configDir = join(parent, 'host')
    const onlineRoot = join(parent, 'online')
    const offlineRoot = join(parent, 'offline')
    writeProjectConfig(onlineRoot, { id: 'directory-online', name: 'Online' })
    writeHostConfig(configDir, [
      { id: 'project-online', name: 'Online', rootPath: onlineRoot },
      { id: 'project-offline', name: 'Offline', rootPath: offlineRoot },
    ])

    try {
      const first = runRegistry(configDir, 'await registry.migrateLegacyLocalProjectDirectoryIdentities()')
      expect(first.result).toMatchObject({
        applied: true,
        restoredProjectIds: ['project-online'],
        unresolvedProjects: [{ projectId: 'project-offline' }],
      })

      writeProjectConfig(offlineRoot, { id: 'directory-offline', name: 'Offline' })
      const second = runRegistry(configDir, 'await registry.migrateLegacyLocalProjectDirectoryIdentities()')
      expect(second.result).toMatchObject({
        applied: true,
        restoredProjectIds: ['project-offline'],
        unresolvedProjects: [],
      })

      const migrated = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'))
      expect(migrated.workspaces).toMatchObject([
        { directoryConfigId: 'directory-online', grantedWorkingDirectoryRoots: [] },
        { directoryConfigId: 'directory-offline', grantedWorkingDirectoryRoots: [] },
      ])
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('requires a Host grant before Project metadata can select an external Pi cwd', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-cwd-grant-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    const externalCwd = join(parent, 'external')
    writeProjectConfig(projectRoot, { id: 'directory-project', name: 'Project', workingDirectory: externalCwd })
    mkdirSync(externalCwd)
    writeHostConfig(configDir, [{
      id: 'project-id',
      name: 'Project',
      rootPath: projectRoot,
      directoryConfigId: 'directory-project',
      grantedWorkingDirectoryRoots: [],
    }])

    try {
      const denied = runRegistry(
        configDir,
        `registry.resolveWorkspaceWorkingDirectory((await import('${CONFIG_STORAGE_MODULE_PATH}')).getWorkspaces()[0], ${JSON.stringify(externalCwd)})`,
      )
      expect(denied.error).toContain('not authorized')

      const granted = runRegistry(
        configDir,
        `registry.grantWorkspaceWorkingDirectory('project-id', ${JSON.stringify(externalCwd)})`,
      )
      expect(granted.error).toBeUndefined()
      expect(granted.result).toMatchObject({ workingDirectory: realpathSync(externalCwd) })

      const resolved = runRegistry(
        configDir,
        `registry.resolveWorkspaceWorkingDirectory((await import('${CONFIG_STORAGE_MODULE_PATH}')).getWorkspaces()[0], ${JSON.stringify(externalCwd)})`,
      )
      expect(resolved.result).toBe(realpathSync(externalCwd))
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('resolves a runtime Project by its case-insensitive Host name without catalog scanning', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-name-resolution-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    writeProjectConfig(projectRoot, { id: 'directory-project', name: 'Directory Name' })
    writeHostConfig(configDir, [{
      id: 'project-id', name: 'Host Name', rootPath: projectRoot, directoryConfigId: 'directory-project',
    }])

    try {
      const response = runRegistry(
        configDir,
        `(await import('${APPLICATION_CONTEXT_MODULE_PATH}')).resolveRuntimeWorkspace('host name')`,
      )
      expect(response.result).toMatchObject({ id: 'project-id', name: 'Host Name' })
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('prefers an exact Project ID when another Project has the same name', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-id-precedence-'))
    const configDir = join(parent, 'host')
    const namedRoot = join(parent, 'named')
    const identifiedRoot = join(parent, 'identified')
    writeProjectConfig(namedRoot, { id: 'directory-named', name: 'Named' })
    writeProjectConfig(identifiedRoot, { id: 'directory-identified', name: 'Identified' })
    writeHostConfig(configDir, [
      { id: 'other-id', name: 'project-id', rootPath: namedRoot, directoryConfigId: 'directory-named' },
      { id: 'project-id', name: 'Target', rootPath: identifiedRoot, directoryConfigId: 'directory-identified' },
    ])

    try {
      const response = runRegistry(
        configDir,
        `(await import('${APPLICATION_CONTEXT_MODULE_PATH}')).resolveRuntimeWorkspaceById('project-id')`,
      )
      expect(response.result).toMatchObject({ id: 'project-id', name: 'Target' })

      writeHostConfig(configDir, [
        { id: 'other-id', name: 'project-id', rootPath: namedRoot, directoryConfigId: 'directory-named' },
      ])
      const removed = runRegistry(
        configDir,
        `(await import('${APPLICATION_CONTEXT_MODULE_PATH}')).resolveRuntimeWorkspaceById('project-id')`,
      )
      expect(removed.result).toBeNull()
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('does not restore runtime identity from an ordinary root config file', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-canonical-runtime-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    writeProjectConfig(projectRoot, { id: 'directory-project', name: 'Project' })
    writeHostConfig(configDir, [{
      id: 'project-id', name: 'Project', rootPath: projectRoot,
      directoryConfigId: 'directory-project', grantedWorkingDirectoryRoots: [],
    }])
    rmSync(join(projectRoot, '.craft-agent'), { recursive: true, force: true })
    writeFileSync(join(projectRoot, 'config.json'), JSON.stringify({
      id: 'directory-project', name: 'Project', slug: 'project', createdAt: 1, updatedAt: 1,
    }))

    try {
      const response = runRegistry(
        configDir,
        `(await import('${APPLICATION_CONTEXT_MODULE_PATH}')).resolveRuntimeWorkspace('project-id')`,
      )
      expect(response.result).toBeNull()
      expect(existsSync(join(projectRoot, '.craft-agent'))).toBeFalse()
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('keeps the Host catalog read free of Project filesystem synchronization', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-catalog-read-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    writeProjectConfig(projectRoot, { id: 'directory-id', name: 'Directory Name' })
    writeHostConfig(configDir, [{
      id: 'project-id', name: 'Host Name', rootPath: projectRoot, directoryConfigId: 'directory-id',
    }])
    const configPath = join(configDir, 'config.json')
    const before = readFileSync(configPath, 'utf8')

    try {
      const response = runRegistry(
        configDir,
        `(await import('${CONFIG_STORAGE_MODULE_PATH}')).getWorkspaces()[0]`,
      )
      expect(response.result).toMatchObject({ id: 'project-id', name: 'Host Name' })
      expect(readFileSync(configPath, 'utf8')).toBe(before)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('derives a legal Windows fallback path for legacy conflicts', () => {
    expect(getLegacyConflictRelativePath(
      String.raw`C:\project`,
      String.raw`C:\project\sessions\conflict.txt`,
      win32,
    )).toBe(String.raw`sessions\conflict.txt`)
    expect(() => getLegacyConflictRelativePath(
      String.raw`C:\project`,
      String.raw`C:\outside\conflict.txt`,
      win32,
    )).toThrow('outside the Project')
  })

  it('keeps low-level Host registration free of filesystem initialization', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-host-project-register-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'not-initialized')
    writeHostConfig(configDir, [])

    try {
      const response = runRegistry(
        configDir,
        `(await import('${CONFIG_STORAGE_MODULE_PATH}')).addWorkspace({ name: 'Host Only', rootPath: ${JSON.stringify(projectRoot)} })`,
      )
      expect(response.error).toBeUndefined()
      expect(existsSync(projectRoot)).toBe(false)
      expect(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).workspaces[0])
        .toMatchObject({ name: 'Host Only', rootPath: projectRoot })
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('registers an existing directory without replacing ordinary files', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-register-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    mkdirSync(projectRoot)
    writeFileSync(join(projectRoot, 'keep.md'), 'keep me')
    writeHostConfig(configDir, [])

    try {
      const response = runRegistry(
        configDir,
        `registry.registerLocalProject('Project', ${JSON.stringify(projectRoot)})`,
      )
      expect(response.error).toBeUndefined()
      expect(readFileSync(join(projectRoot, 'keep.md'), 'utf8')).toBe('keep me')
      expect(readFileSync(join(projectRoot, '.craft-agent', 'config.json'), 'utf8')).toContain('Project')
      const host = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'))
      const directory = JSON.parse(readFileSync(join(projectRoot, '.craft-agent', 'config.json'), 'utf8'))
      expect(host.workspaces[0].directoryConfigId).toBe(directory.id)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('does not claim root files that merely resemble legacy Host state', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-ordinary-config-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    mkdirSync(join(projectRoot, 'sources', 'ordinary-source'), { recursive: true })
    mkdirSync(join(projectRoot, 'sessions', 'ordinary-session'), { recursive: true })
    writeFileSync(join(projectRoot, 'config.json'), JSON.stringify({
      id: 'ordinary-app', name: 'Ordinary App', slug: 'ordinary-app', createdAt: 1,
    }))
    writeFileSync(join(projectRoot, 'README.md'), '# Keep ordinary files\n')
    writeFileSync(join(projectRoot, 'sources', 'ordinary-source', 'keep.txt'), 'source data')
    writeFileSync(join(projectRoot, 'sessions', 'ordinary-session', 'keep.txt'), 'session data')
    writeHostConfig(configDir, [])

    try {
      const response = runRegistry(
        configDir,
        `(registry.registerLocalProject('Storyflow Project', ${JSON.stringify(projectRoot)}), (await import('${CONFIG_STORAGE_MODULE_PATH}')).getWorkspaces())`,
      )
      expect(response.error).toBeUndefined()
      expect(readFileSync(join(projectRoot, 'config.json'), 'utf8')).toContain('ordinary-app')
      expect(readFileSync(join(projectRoot, 'README.md'), 'utf8')).toBe('# Keep ordinary files\n')
      expect(readFileSync(join(projectRoot, 'sources', 'ordinary-source', 'keep.txt'), 'utf8')).toBe('source data')
      expect(readFileSync(join(projectRoot, 'sessions', 'ordinary-session', 'keep.txt'), 'utf8')).toBe('session data')
      expect(JSON.parse(readFileSync(join(projectRoot, '.craft-agent', 'config.json'), 'utf8')).id)
        .not.toBe('ordinary-app')
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rebases only paths owned by the previous Project root', () => {
    expect(rebasePathWithinProjectRoot('/old/project/chapters/1.md', '/old/project', '/new/project'))
      .toBe('/new/project/chapters/1.md')
    expect(rebasePathWithinProjectRoot('/external/reference', '/old/project', '/new/project'))
      .toBe('/external/reference')
  })

  it('rebases legacy Session locators lazily when loading them from the moved root', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-session-rebase-'))
    const previousRoot = join(parent, 'previous')
    const currentRoot = join(parent, 'current')
    const externalCwd = join(parent, 'external')

    try {
      writeSessionHeader(currentRoot, 'session-1', {
        workspaceRootPath: previousRoot,
        workingDirectory: join(previousRoot, 'drafts'),
        sdkCwd: externalCwd,
        branchFromSessionPath: join(previousRoot, '.craft-agent', 'sessions', 'parent'),
        branchFromSdkCwd: join(previousRoot, 'drafts'),
      })

      const loaded = loadSession(currentRoot, 'session-1')
      expect(loaded?.workspaceRootPath).toBe(currentRoot)
      expect(loaded?.workingDirectory).toBe(join(currentRoot, 'drafts'))
      expect(loaded?.sdkCwd).toBe(externalCwd)
      expect(loaded?.branchFromSessionPath).toBe(join(currentRoot, '.craft-agent', 'sessions', 'parent'))
      expect(loaded?.branchFromSdkCwd).toBe(join(currentRoot, 'drafts'))

      const [metadata] = listSessions(currentRoot)
      expect(metadata?.workspaceRootPath).toBe(currentRoot)
      expect(metadata?.workingDirectory).toBe(join(currentRoot, 'drafts'))
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('keeps the Host Project ID while relinking its root and default cwd', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-relink-'))
    const configDir = join(parent, 'host')
    const previousRoot = join(parent, 'moved-from')
    const currentRoot = join(parent, 'moved-to')
    writeProjectConfig(currentRoot, {
      id: 'directory-metadata-id',
      name: 'Moved Project',
      workingDirectory: join(previousRoot, 'drafts'),
    })
    writeHostConfig(configDir, [{
      id: 'project-stable',
      name: 'Moved Project',
      rootPath: previousRoot,
      directoryConfigId: 'directory-metadata-id',
    }])

    try {
      const response = runRegistry(
        configDir,
        `await registry.relinkWorkspaceRoot('project-stable', ${JSON.stringify(currentRoot)})`,
      )
      expect(response.error).toBeUndefined()

      const hostConfig = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'))
      const directoryConfig = JSON.parse(readFileSync(join(currentRoot, '.craft-agent', 'config.json'), 'utf8'))
      const canonicalRoot = realpathSync(currentRoot)
      expect(hostConfig.activeWorkspaceId).toBe('project-stable')
      expect(hostConfig.workspaces[0]).toMatchObject({ id: 'project-stable', rootPath: canonicalRoot })
      expect(directoryConfig.id).toBe('directory-metadata-id')
      expect(directoryConfig.defaults.workingDirectory).toBe(join(canonicalRoot, 'drafts'))
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects a relink target already registered through another path alias', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-root-conflict-'))
    const configDir = join(parent, 'host')
    const registeredRoot = join(parent, 'registered')
    const aliasRoot = join(parent, 'alias')
    writeProjectConfig(registeredRoot, { id: 'directory-registered', name: 'Registered' })
    symlinkSync(registeredRoot, aliasRoot, 'dir')
    writeHostConfig(configDir, [
      { id: 'project-missing', name: 'Missing', rootPath: join(parent, 'missing'), directoryConfigId: 'directory-registered' },
      { id: 'project-registered', name: 'Registered', rootPath: registeredRoot, directoryConfigId: 'directory-registered' },
    ], 'project-missing')

    try {
      const response = runRegistry(
        configDir,
        `await registry.relinkWorkspaceRoot('project-missing', ${JSON.stringify(aliasRoot)})`,
      )
      expect(response.error).toContain('already belongs')
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects copied Project state instead of assigning colliding Sessions a second Host identity', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-copy-conflict-'))
    const configDir = join(parent, 'host')
    const registeredRoot = join(parent, 'registered')
    const copiedRoot = join(parent, 'copied')
    writeProjectConfig(registeredRoot, { id: 'copied-directory-id', name: 'Registered' })
    writeProjectConfig(copiedRoot, { id: 'copied-directory-id', name: 'Copied' })
    writeSessionHeader(registeredRoot, 'same-session', { workspaceRootPath: registeredRoot })
    writeSessionHeader(copiedRoot, 'same-session', { workspaceRootPath: copiedRoot })
    writeHostConfig(configDir, [
      { id: 'project-registered', name: 'Registered', rootPath: registeredRoot },
    ])

    try {
      const response = runRegistry(
        configDir,
        `registry.registerLocalProject('Copied', ${JSON.stringify(copiedRoot)})`,
      )
      expect(response.error).toContain('already registered')
      expect(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).workspaces).toHaveLength(1)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('requires relink when moved Project content is selected through Add Project', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-readd-moved-'))
    const configDir = join(parent, 'host')
    const movedRoot = join(parent, 'moved')
    writeProjectConfig(movedRoot, { id: 'directory-moved', name: 'Moved' })
    writeHostConfig(configDir, [{
      id: 'project-stable', name: 'Moved', rootPath: join(parent, 'missing'),
      directoryConfigId: 'directory-moved',
    }])

    try {
      const response = runRegistry(
        configDir,
        `registry.registerLocalProject('Moved', ${JSON.stringify(movedRoot)})`,
      )
      expect(response.error).toContain('Relink')
      expect(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).workspaces).toHaveLength(1)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('marks a replaced locator unavailable without adopting the replacement identity', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-replaced-root-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    writeProjectConfig(projectRoot, { id: 'directory-replacement', name: 'Replacement' })
    writeHostConfig(configDir, [{
      id: 'project-stable', name: 'Original', rootPath: projectRoot,
      directoryConfigId: 'directory-original',
    }])

    try {
      const response = runRegistry(
        configDir,
        `({ workspace: (await import('${CONFIG_STORAGE_MODULE_PATH}')).getWorkspaces()[0], available: registry.isWorkspaceRootAvailable((await import('${CONFIG_STORAGE_MODULE_PATH}')).getWorkspaces()[0]), runtimeLookup: (await import('${CONFIG_STORAGE_MODULE_PATH}')).getWorkspaceByNameOrId('project-stable') })`,
      )
      expect(response.error).toBeUndefined()
      expect(response.result).toMatchObject({
        available: false,
        runtimeLookup: null,
        workspace: { name: 'Original' },
      })
      expect(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).workspaces[0].name)
        .toBe('Original')
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects Add Project when the same path now contains a different Project', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-readd-replaced-root-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    writeProjectConfig(projectRoot, { id: 'directory-replacement', name: 'Replacement' })
    writeHostConfig(configDir, [{
      id: 'project-stable', name: 'Original', rootPath: projectRoot,
      directoryConfigId: 'directory-original',
    }])

    try {
      const response = runRegistry(
        configDir,
        `registry.registerLocalProject('Replacement', ${JSON.stringify(projectRoot)})`,
      )
      expect(response.error).toContain('no longer matches')
      expect(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).workspaces[0])
        .toMatchObject({ id: 'project-stable', directoryConfigId: 'directory-original' })
      expect(JSON.parse(readFileSync(join(projectRoot, '.craft-agent', 'config.json'), 'utf8')).id)
        .toBe('directory-replacement')
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects remote conversion when the local Project identity is unavailable', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-remote-replaced-root-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    writeProjectConfig(projectRoot, { id: 'directory-replacement', name: 'Replacement' })
    writeHostConfig(configDir, [{
      id: 'project-stable', name: 'Original', rootPath: projectRoot,
      directoryConfigId: 'directory-original',
    }])

    try {
      const response = runRegistry(
        configDir,
        `await (await import('${CONFIG_STORAGE_MODULE_PATH}')).updateWorkspaceRemoteServer('project-stable', { url: 'wss://remote.example.test', token: 'secret', remoteWorkspaceId: 'remote-project' })`,
      )
      expect(response.error).toContain('Relink this Project')
      expect(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).workspaces[0].remoteServer)
        .toBeUndefined()
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('binds a legacy Host registration only after the user selects that same directory', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-bind-legacy-root-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    writeProjectConfig(projectRoot, { id: 'directory-legacy', name: 'Legacy' })
    writeHostConfig(configDir, [{
      id: 'project-stable', name: 'Legacy', rootPath: projectRoot,
    }])

    try {
      const before = runRegistry(
        configDir,
        `({ workspace: (await import('${CONFIG_STORAGE_MODULE_PATH}')).getWorkspaces()[0], available: registry.isWorkspaceRootAvailable((await import('${CONFIG_STORAGE_MODULE_PATH}')).getWorkspaces()[0]) })`,
      )
      expect(before.result).toMatchObject({
        available: false,
        workspace: { id: 'project-stable' },
      })

      const response = runRegistry(
        configDir,
        `registry.registerLocalProject('Legacy', ${JSON.stringify(projectRoot)})`,
      )
      expect(response.error).toBeUndefined()
      expect(response.result).toMatchObject({
        id: 'project-stable',
        directoryConfigId: 'directory-legacy',
        rootAvailable: true,
      })
      expect(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).workspaces[0])
        .toMatchObject({ id: 'project-stable', directoryConfigId: 'directory-legacy' })
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('does not merge a legacy Session symlink into existing Project state', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-legacy-session-symlink-'))
    const projectRoot = join(parent, 'project')
    const outsideSessions = join(parent, 'outside-sessions')
    mkdirSync(join(projectRoot, '.craft-agent', 'sessions'), { recursive: true })
    mkdirSync(outsideSessions)
    writeFileSync(join(projectRoot, 'config.json'), JSON.stringify({
      id: 'directory-legacy', name: 'Legacy', slug: 'legacy', createdAt: 1, updatedAt: 1,
    }))
    writeFileSync(join(outsideSessions, 'keep.txt'), 'keep')
    symlinkSync(outsideSessions, join(projectRoot, 'sessions'), 'dir')

    try {
      expect(loadWorkspaceConfig(projectRoot)).toBeNull()
      expect(existsSync(join(projectRoot, 'config.json'))).toBeTrue()
      expect(existsSync(join(projectRoot, '.craft-agent', 'config.json'))).toBeFalse()
      expect(loadWorkspaceConfig(projectRoot)).toBeNull()
      expect(readFileSync(join(outsideSessions, 'keep.txt'), 'utf8')).toBe('keep')
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('does not move legacy conflicts through a symlinked migration fallback', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-legacy-fallback-symlink-'))
    const projectRoot = join(parent, 'project')
    const outsideFallback = join(parent, 'outside-fallback')
    mkdirSync(join(projectRoot, '.craft-agent', 'sessions'), { recursive: true })
    mkdirSync(join(projectRoot, 'sessions'), { recursive: true })
    mkdirSync(outsideFallback)
    writeFileSync(join(projectRoot, 'config.json'), JSON.stringify({
      id: 'directory-legacy', name: 'Legacy', slug: 'legacy', createdAt: 1, updatedAt: 1,
    }))
    writeFileSync(join(projectRoot, '.craft-agent', 'sessions', 'conflict.txt'), 'canonical')
    writeFileSync(join(projectRoot, 'sessions', 'conflict.txt'), 'legacy')
    symlinkSync(outsideFallback, join(projectRoot, '.craft-agent', 'legacy-root'), 'dir')

    try {
      expect(loadWorkspaceConfig(projectRoot)).toBeNull()
      expect(existsSync(join(projectRoot, 'config.json'))).toBeTrue()
      expect(readFileSync(join(projectRoot, 'sessions', 'conflict.txt'), 'utf8')).toBe('legacy')
      expect(readdirSync(outsideFallback)).toEqual([])
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('keeps the legacy config until every state move succeeds', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-legacy-commit-marker-'))
    const projectRoot = join(parent, 'project')
    const fallbackRoot = join(projectRoot, '.craft-agent', 'legacy-root')
    mkdirSync(join(projectRoot, '.craft-agent', 'sessions'), { recursive: true })
    mkdirSync(join(projectRoot, 'sessions'), { recursive: true })
    mkdirSync(fallbackRoot)
    writeFileSync(join(projectRoot, 'config.json'), JSON.stringify({
      id: 'directory-legacy', name: 'Legacy', slug: 'legacy', createdAt: 1, updatedAt: 1,
    }))
    writeFileSync(join(projectRoot, '.craft-agent', 'sessions', 'conflict.txt'), 'canonical')
    writeFileSync(join(projectRoot, 'sessions', 'conflict.txt'), 'legacy')

    chmodSync(fallbackRoot, 0o555)
    try {
      expect(() => loadWorkspaceConfig(projectRoot)).toThrow(expect.objectContaining({ code: 'EACCES' }))
      expect(existsSync(join(projectRoot, 'config.json'))).toBeTrue()
      expect(existsSync(join(projectRoot, '.craft-agent', 'config.json'))).toBeFalse()
      expect(readFileSync(join(projectRoot, 'sessions', 'conflict.txt'), 'utf8')).toBe('legacy')
    } finally {
      chmodSync(fallbackRoot, 0o755)
    }

    try {
      expect(loadWorkspaceConfig(projectRoot)?.id).toBe('directory-legacy')
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('lets the unavailable-project relink flow verify a legacy same-path registration', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-relink-legacy-root-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    writeProjectConfig(projectRoot, { id: 'directory-legacy', name: 'Legacy' })
    writeHostConfig(configDir, [{
      id: 'project-stable', name: 'Legacy', rootPath: projectRoot,
    }])

    try {
      const response = runRegistry(
        configDir,
        `await registry.relinkWorkspaceRoot('project-stable', ${JSON.stringify(projectRoot)})`,
      )
      expect(response.error).toBeUndefined()
      expect(response.result).toMatchObject({
        id: 'project-stable',
        directoryConfigId: 'directory-legacy',
        rootAvailable: true,
      })
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('does not migrate an unverified legacy locator while listing Projects', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-list-unverified-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    mkdirSync(join(projectRoot, 'sessions', 'session-legacy'), { recursive: true })
    writeFileSync(join(projectRoot, 'config.json'), JSON.stringify({
      id: 'directory-replacement', name: 'Replacement', slug: 'replacement',
      createdAt: 1, updatedAt: 1,
    }))
    writeFileSync(join(projectRoot, 'sessions', 'session-legacy', 'keep.txt'), 'keep')
    writeHostConfig(configDir, [{
      id: 'project-stable', name: 'Original', rootPath: projectRoot,
      directoryConfigId: 'directory-original',
    }])

    try {
      const response = runRegistry(
        configDir,
        `({ workspace: (await import('${CONFIG_STORAGE_MODULE_PATH}')).getWorkspaces()[0], available: registry.isWorkspaceRootAvailable((await import('${CONFIG_STORAGE_MODULE_PATH}')).getWorkspaces()[0]) })`,
      )
      expect(response.result).toMatchObject({
        available: false,
        workspace: { id: 'project-stable', name: 'Original' },
      })
      expect(existsSync(join(projectRoot, '.craft-agent'))).toBe(false)
      expect(readFileSync(join(projectRoot, 'sessions', 'session-legacy', 'keep.txt'), 'utf8'))
        .toBe('keep')
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('does not migrate a rejected legacy relink target', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-relink-rejected-'))
    const configDir = join(parent, 'host')
    const targetRoot = join(parent, 'target')
    mkdirSync(targetRoot)
    writeFileSync(join(targetRoot, 'config.json'), JSON.stringify({
      id: 'legacy-project', name: 'Legacy', slug: 'legacy', createdAt: 1, updatedAt: 1,
    }))
    writeFileSync(join(targetRoot, 'craft-writing.json'), JSON.stringify({ schemaVersion: 1, type: 'novel' }))
    writeFileSync(join(targetRoot, 'README.md'), 'unchanged')
    writeHostConfig(configDir, [{
      id: 'project-stable',
      name: 'Legacy',
      rootPath: join(parent, 'missing'),
      directoryConfigId: 'legacy-project',
    }])

    try {
      const response = runRegistry(
        configDir,
        `await registry.relinkWorkspaceRoot('project-stable', ${JSON.stringify(targetRoot)}, ['missing-session'])`,
      )
      expect(response.error).toContain('existing Storyflow Project')
      expect(readFileSync(join(targetRoot, 'README.md'), 'utf8')).toBe('unchanged')
      expect(existsSync(join(targetRoot, 'config.json'))).toBe(true)
      expect(existsSync(join(targetRoot, '.craft-agent'))).toBe(false)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects a Project state directory symlink without touching its target', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-state-symlink-'))
    const configDir = join(parent, 'host')
    const targetRoot = join(parent, 'target')
    const outsideState = join(parent, 'outside-state')
    mkdirSync(targetRoot)
    mkdirSync(outsideState)
    const outsideConfig = JSON.stringify({
      id: 'outside-project', name: 'Outside', slug: 'outside', createdAt: 1, updatedAt: 1,
    })
    writeFileSync(join(outsideState, 'config.json'), outsideConfig)
    symlinkSync(outsideState, join(targetRoot, '.craft-agent'), 'dir')
    writeHostConfig(configDir, [{ id: 'project-stable', name: 'Project', rootPath: join(parent, 'missing') }])

    try {
      const response = runRegistry(
        configDir,
        `await registry.relinkWorkspaceRoot('project-stable', ${JSON.stringify(targetRoot)})`,
      )
      expect(response.error).toBeDefined()
      expect(readFileSync(join(outsideState, 'config.json'), 'utf8')).toBe(outsideConfig)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('does not initialize a new Project through a state-directory symlink', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-create-state-symlink-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    const outsideState = join(parent, 'outside-state')
    mkdirSync(projectRoot)
    mkdirSync(outsideState)
    symlinkSync(outsideState, join(projectRoot, '.craft-agent'), 'dir')
    writeHostConfig(configDir, [])

    try {
      const response = runRegistry(
        configDir,
        `registry.registerLocalProject('Project', ${JSON.stringify(projectRoot)})`,
      )
      expect(response.error).toContain('symbolic link')
      expect(readdirSync(outsideState)).toEqual([])
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects a Project statuses directory symlink without touching its target', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-statuses-symlink-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    const outsideStatuses = join(parent, 'outside-statuses')
    const outsideConfigPath = join(outsideStatuses, 'config.json')
    mkdirSync(join(projectRoot, '.craft-agent'), { recursive: true })
    mkdirSync(outsideStatuses)
    writeFileSync(outsideConfigPath, '{"keep":true}\n')
    symlinkSync(outsideStatuses, join(projectRoot, '.craft-agent', 'statuses'), 'dir')
    writeHostConfig(configDir, [])

    try {
      const response = runRegistry(
        configDir,
        `registry.registerLocalProject('Project', ${JSON.stringify(projectRoot)})`,
      )
      expect(response.error).toContain('symbolic link')
      expect(existsSync(join(projectRoot, '.craft-agent', 'config.json'))).toBe(false)
      const retry = runRegistry(
        configDir,
        `registry.registerLocalProject('Project', ${JSON.stringify(projectRoot)})`,
      )
      expect(retry.error).toContain('symbolic link')
      expect(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).workspaces).toEqual([])
      expect(readFileSync(outsideConfigPath, 'utf8')).toBe('{"keep":true}\n')
      expect(existsSync(join(outsideStatuses, 'icons'))).toBe(false)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects a Project status-icons directory symlink without touching its target', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-status-icons-symlink-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    const outsideIcons = join(parent, 'outside-icons')
    const outsideIconPath = join(outsideIcons, 'keep.svg')
    mkdirSync(join(projectRoot, '.craft-agent', 'statuses'), { recursive: true })
    mkdirSync(outsideIcons)
    writeFileSync(outsideIconPath, '<svg>keep</svg>')
    symlinkSync(outsideIcons, join(projectRoot, '.craft-agent', 'statuses', 'icons'), 'dir')
    writeHostConfig(configDir, [])

    try {
      const response = runRegistry(
        configDir,
        `registry.registerLocalProject('Project', ${JSON.stringify(projectRoot)})`,
      )
      expect(response.error).toContain('symbolic link')
      expect(readFileSync(outsideIconPath, 'utf8')).toBe('<svg>keep</svg>')
      expect(existsSync(join(outsideIcons, 'backlog.svg'))).toBe(false)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects a broken Project status-config symlink without creating its target', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-status-config-symlink-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    const outsideConfigPath = join(parent, 'outside', 'status-config.json')
    mkdirSync(join(projectRoot, '.craft-agent', 'statuses'), { recursive: true })
    mkdirSync(join(parent, 'outside'))
    symlinkSync(outsideConfigPath, join(projectRoot, '.craft-agent', 'statuses', 'config.json'))
    writeHostConfig(configDir, [])

    try {
      const response = runRegistry(
        configDir,
        `registry.registerLocalProject('Project', ${JSON.stringify(projectRoot)})`,
      )
      expect(response.error).toContain('symbolic link')
      expect(existsSync(outsideConfigPath)).toBe(false)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects a valid Project status-config symlink without reading outside the Project', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-status-config-read-symlink-'))
    const projectRoot = join(parent, 'project')
    const outsideConfigPath = join(parent, 'outside-status-config.json')
    const outsideConfig = JSON.stringify({
      version: 1,
      statuses: [
        { id: 'todo', label: 'Todo', category: 'open', isFixed: true, isDefault: true, order: 0 },
        { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 1 },
        { id: 'cancelled', label: 'Cancelled', category: 'closed', isFixed: true, isDefault: false, order: 2 },
        { id: 'outside-only', label: 'Outside only', category: 'open', isFixed: false, isDefault: false, order: 3 },
      ],
      defaultStatusId: 'todo',
    })
    mkdirSync(join(projectRoot, '.craft-agent', 'statuses'), { recursive: true })
    writeFileSync(outsideConfigPath, outsideConfig)
    symlinkSync(outsideConfigPath, join(projectRoot, '.craft-agent', 'statuses', 'config.json'))

    try {
      expect(loadStatusConfig(projectRoot).statuses.some(status => status.id === 'outside-only')).toBe(false)
      expect(readFileSync(outsideConfigPath, 'utf8')).toBe(outsideConfig)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects a status icon ID that would write outside the Project', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-status-icon-traversal-'))
    const projectRoot = join(parent, 'project')
    const outsideDir = join(parent, 'outside')
    const outsideIconPath = join(outsideDir, 'escaped.svg')
    mkdirSync(projectRoot)
    mkdirSync(outsideDir)

    try {
      await expect(downloadStatusIcon(
        projectRoot,
        '../../../../outside/escaped',
        'data:image/svg+xml,%3Csvg%2F%3E',
      )).rejects.toThrow('status ID')
      expect(existsSync(outsideIconPath)).toBe(false)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects a Project labels directory symlink without touching its target', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-labels-symlink-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    const outsideLabels = join(parent, 'outside-labels')
    const outsideConfigPath = join(outsideLabels, 'config.json')
    mkdirSync(join(projectRoot, '.craft-agent'), { recursive: true })
    mkdirSync(outsideLabels)
    writeFileSync(outsideConfigPath, '{"keep":true}\n')
    symlinkSync(outsideLabels, join(projectRoot, '.craft-agent', 'labels'), 'dir')
    writeHostConfig(configDir, [])

    try {
      const response = runRegistry(
        configDir,
        `registry.registerLocalProject('Project', ${JSON.stringify(projectRoot)})`,
      )
      expect(response.error).toContain('symbolic link')
      expect(readFileSync(outsideConfigPath, 'utf8')).toBe('{"keep":true}\n')
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects a broken Project label-config symlink without creating its target', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-label-config-symlink-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    const outsideConfigPath = join(parent, 'outside', 'label-config.json')
    mkdirSync(join(projectRoot, '.craft-agent', 'labels'), { recursive: true })
    mkdirSync(join(parent, 'outside'))
    symlinkSync(outsideConfigPath, join(projectRoot, '.craft-agent', 'labels', 'config.json'))
    writeHostConfig(configDir, [])

    try {
      const response = runRegistry(
        configDir,
        `registry.registerLocalProject('Project', ${JSON.stringify(projectRoot)})`,
      )
      expect(response.error).toContain('symbolic link')
      expect(existsSync(outsideConfigPath)).toBe(false)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects a valid Project label-config symlink without reading outside the Project', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-label-config-read-symlink-'))
    const projectRoot = join(parent, 'project')
    const outsideConfigPath = join(parent, 'outside-label-config.json')
    const outsideConfig = JSON.stringify({
      version: 1,
      labels: [{
        id: 'outside-only',
        name: 'Outside only',
        color: { light: '#000000', dark: '#ffffff' },
      }],
    })
    mkdirSync(join(projectRoot, '.craft-agent', 'labels'), { recursive: true })
    writeFileSync(outsideConfigPath, outsideConfig)
    symlinkSync(outsideConfigPath, join(projectRoot, '.craft-agent', 'labels', 'config.json'))

    try {
      expect(loadLabelConfig(projectRoot).labels.some(label => label.id === 'outside-only')).toBe(false)
      expect(readFileSync(outsideConfigPath, 'utf8')).toBe(outsideConfig)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects an unrelated Project after restart even when no Sessions were indexed', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-relink-fingerprint-'))
    const configDir = join(parent, 'host')
    const unrelatedRoot = join(parent, 'unrelated')
    writeProjectConfig(unrelatedRoot, { id: 'directory-b', name: 'Other Project' })
    writeHostConfig(configDir, [{
      id: 'project-a',
      name: 'Moved Project',
      rootPath: join(parent, 'missing'),
      directoryConfigId: 'directory-a',
    }])

    try {
      const response = runRegistry(
        configDir,
        `await registry.relinkWorkspaceRoot('project-a', ${JSON.stringify(unrelatedRoot)})`,
      )
      expect(response.error).toContain('different Storyflow Project')
      expect(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).workspaces[0].rootPath)
        .toBe(join(parent, 'missing'))
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })
})

describe('Project availability under transient file-sharing errors', () => {
  it('keeps an intact Project available when the first config reads fail with EBUSY', () => {
    const root = mkdtempSync(join(tmpdir(), 'storyflow-project-transient-read-'))
    writeProjectConfig(root, { id: 'directory-a', name: 'Busy Project' })
    const configPath = join(root, '.craft-agent', 'config.json')
    const originalRead = fs.readFileSync
    let busyReads = 0
    const read = spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === configPath && busyReads < 2) {
        busyReads += 1
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      }
      return originalRead(...args)
    }) as typeof fs.readFileSync)

    try {
      expect(isWorkspaceRootAvailable({
        id: 'project-a',
        name: 'Busy Project',
        slug: 'busy-project',
        rootPath: root,
        directoryConfigId: 'directory-a',
        createdAt: 1,
      })).toBe(true)
      expect(busyReads).toBe(2)
    } finally {
      read.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reports a non-transient config read failure with its code instead of hiding it', () => {
    const root = mkdtempSync(join(tmpdir(), 'storyflow-project-denied-read-'))
    writeProjectConfig(root, { id: 'directory-a', name: 'Denied Project' })
    const configPath = join(root, '.craft-agent', 'config.json')
    const originalRead = fs.readFileSync
    const read = spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === configPath) {
        throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
      }
      return originalRead(...args)
    }) as typeof fs.readFileSync)
    const warn = spyOn(console, 'warn').mockImplementation(() => {})

    try {
      expect(isWorkspaceRootAvailable({
        id: 'project-a',
        name: 'Denied Project',
        slug: 'denied-project',
        rootPath: root,
        directoryConfigId: 'directory-a',
        createdAt: 1,
      })).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toContain('EIO')
      expect(String(warn.mock.calls[0]?.[0])).toContain(configPath)
    } finally {
      read.mockRestore()
      warn.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('authorizes working directories when workspace.rootPath goes through a Windows-style directory junction', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-junction-root-'))
    const oneDriveDocs = join(parent, 'OneDrive', 'Documents')
    const realProjectRoot = join(oneDriveDocs, 'Novel')
    const realChapters = join(realProjectRoot, 'chapters')
    const logicalDocs = join(parent, 'Documents')
    const logicalProjectRoot = join(logicalDocs, 'Novel')
    const logicalChapters = join(logicalProjectRoot, 'chapters')
    const outsideDir = join(parent, 'Outside')
    const realGrantedDir = join(parent, 'OneDrive', 'Reference')

    mkdirSync(realChapters, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    mkdirSync(realGrantedDir, { recursive: true })
    writeProjectConfig(realProjectRoot, { id: 'directory-novel', name: 'Novel' })
    symlinkSync(oneDriveDocs, logicalDocs, process.platform === 'win32' ? 'junction' : 'dir')

    try {
      const canonicalProjectRoot = realpathSync(realProjectRoot)
      const canonicalChapters = realpathSync(realChapters)
      const canonicalGrantedDir = realpathSync(realGrantedDir)
      const workspace = {
        id: 'project-novel',
        name: 'Novel',
        slug: 'novel',
        rootPath: logicalProjectRoot,
        directoryConfigId: 'directory-novel',
        grantedWorkingDirectoryRoots: [canonicalGrantedDir],
        createdAt: 1,
      }

      expect(resolveVerifiedWorkspaceWorkingDirectory(workspace, logicalProjectRoot, true)).toBe(canonicalProjectRoot)
      expect(resolveVerifiedWorkspaceWorkingDirectory(workspace, logicalChapters, true)).toBe(canonicalChapters)
      expect(resolveVerifiedWorkspaceWorkingDirectory(workspace, realChapters, true)).toBe(canonicalChapters)
      expect(resolveVerifiedWorkspaceWorkingDirectory(workspace, join(logicalProjectRoot, 'drafts'), true)).toBe(
        join(canonicalProjectRoot, 'drafts'),
      )
      expect(resolveVerifiedWorkspaceWorkingDirectory(workspace, realGrantedDir, true)).toBe(canonicalGrantedDir)
      expect(() => resolveVerifiedWorkspaceWorkingDirectory(workspace, outsideDir, true)).toThrow(
        'Working directory is not authorized for this Project. Select the folder again.',
      )
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('rejects a retargeted granted directory replaced with a symlink or junction to another location', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-project-retargeted-grant-'))
    const projectRoot = join(parent, 'Project')
    const grantedDir = join(parent, 'Granted')
    const secretDir = join(parent, 'Secret')
    mkdirSync(projectRoot, { recursive: true })
    mkdirSync(grantedDir, { recursive: true })
    mkdirSync(secretDir, { recursive: true })
    writeProjectConfig(projectRoot, { id: 'directory-project', name: 'Project' })

    try {
      const canonicalGrantedDir = realpathSync(grantedDir)
      const workspace = {
        id: 'project-1',
        name: 'Project',
        slug: 'project',
        rootPath: realpathSync(projectRoot),
        directoryConfigId: 'directory-project',
        grantedWorkingDirectoryRoots: [canonicalGrantedDir],
        createdAt: 1,
      }

      // Replace the previously granted directory with a symlink/junction pointing elsewhere.
      rmSync(grantedDir, { recursive: true, force: true })
      symlinkSync(secretDir, grantedDir, process.platform === 'win32' ? 'junction' : 'dir')

      expect(() => resolveVerifiedWorkspaceWorkingDirectory(workspace, grantedDir, true)).toThrow(
        'Working directory is not authorized for this Project. Select the folder again.',
      )
      expect(() => resolveVerifiedWorkspaceWorkingDirectory(workspace, secretDir, true)).toThrow(
        'Working directory is not authorized for this Project. Select the folder again.',
      )
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })
})
