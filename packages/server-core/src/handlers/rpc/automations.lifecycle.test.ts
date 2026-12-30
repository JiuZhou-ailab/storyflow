// input: Project automation RPCs, Host lifecycle, and interrupted filesystem writes
// output: Regression coverage for revocation, path ownership, history reads, and config recovery
// pos: Guards the Project automation boundary through registered RPC handlers

import { describe, expect, it } from 'bun:test'
import { appendAutomationHistoryEntry } from '@craft-agent/shared/automations/history-store'
import { AUTOMATIONS_HISTORY_FILE } from '@craft-agent/shared/automations/constants'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { HandlerFn } from '@craft-agent/server-core/transport'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runIsolatedJson } from '../../sessions/isolated-test-runner'
import { registerAutomationsHandlers } from './automations'

const AUTOMATIONS_HANDLER_PATH = pathToFileURL(join(import.meta.dir, 'automations.ts')).href
const SESSION_MANAGER_PATH = pathToFileURL(join(import.meta.dir, '..', '..', 'sessions', 'SessionManager.ts')).href

describe('Project Automation execution lifecycle', () => {
  for (const { scenario, enabled, cron } of [
    { scenario: 'project automations are disabled', enabled: false, cron: '0 9 * * *' },
    { scenario: 'the file contains an invalid schedule', enabled: true, cron: 'invalid cron' },
  ]) {
    it(`deletes a unique ID-less task when ${scenario}`, () => {
      const parent = mkdtempSync(join(tmpdir(), 'storyflow-idless-delete-'))
      const configDir = join(parent, 'host')
      const root = join(parent, 'project')
      const keep = { cron: '0 8 * * *', actions: [{ type: 'prompt', prompt: 'keep' }] }
      const remove = { cron, actions: [{ type: 'prompt', prompt: 'remove' }] }
      try {
        mkdirSync(configDir)
        mkdirSync(join(root, '.craft-agent'), { recursive: true })
        writeFileSync(join(root, '.craft-agent', 'config.json'), JSON.stringify({
          id: 'directory-id', name: 'Project', slug: 'project', createdAt: 1, updatedAt: 1,
        }))
        writeFileSync(join(configDir, 'config.json'), JSON.stringify({
          workspaces: [{ id: 'project-1', name: 'Project', slug: 'project', rootPath: root,
            createdAt: 1, directoryConfigId: 'directory-id', automationsEnabled: enabled }],
          activeWorkspaceId: 'project-1', activeSessionId: null,
        }))
        writeFileSync(join(root, 'automations.json'), JSON.stringify({ automations: { SchedulerTick: [keep, remove] } }))
        const result = runIsolatedJson(configDir, 'DELETE_RESULT', `
          import { registerAutomationsHandlers } from '${AUTOMATIONS_HANDLER_PATH}';
          import { SessionManager } from '${SESSION_MANAGER_PATH}';
          import { RPC_CHANNELS } from '@craft-agent/shared/protocol';
          const manager = new SessionManager();
          const handlers = new Map();
          try {
            manager.setupConfigWatcher(${JSON.stringify(root)}, 'project-1');
            registerAutomationsHandlers({ handle: (channel, handler) => handlers.set(channel, handler) }, {
              platform: { logger: console }, sessionManager: manager,
            });
            const get = async () => (await handlers.get(RPC_CHANNELS.automations.GET)(null, 'project-1')).automations.SchedulerTick;
            const before = await get();
            const snapshot = JSON.stringify(before[1]);
            await handlers.get(RPC_CHANNELS.automations.DELETE)(null, 'project-1', { event: 'SchedulerTick', snapshot });
            console.log('DELETE_RESULT=' + JSON.stringify({ before, after: await get() }));
          } finally { manager.cleanup(); }
        `)
        expect(result).toEqual({ before: [keep, remove], after: [keep] })
      } finally {
        rmSync(parent, { recursive: true, force: true })
      }
    })
  }

  it('keeps the original config and loads its rules after an interrupted write', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-automation-config-write-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    mkdirSync(join(projectRoot, '.craft-agent'), { recursive: true })
    mkdirSync(configDir)
    writeFileSync(join(projectRoot, '.craft-agent', 'config.json'), JSON.stringify({
      id: 'directory-id', name: 'Project', slug: 'project', createdAt: 1, updatedAt: 1,
    }))
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [{
        id: 'project-1', name: 'Project', slug: 'project', rootPath: projectRoot,
        createdAt: 1, directoryConfigId: 'directory-id', automationsEnabled: true,
      }],
      activeWorkspaceId: 'project-1', activeSessionId: null,
    }))

    try {
      const result = runIsolatedJson(configDir, 'AUTOMATION_CONFIG_WRITE', `
        import { spyOn } from 'bun:test';
        import * as fs from 'node:fs';
        import * as fsPromises from 'node:fs/promises';
        import { join } from 'node:path';
        import { registerAutomationsHandlers } from '${AUTOMATIONS_HANDLER_PATH}';
        import { SessionManager } from '${SESSION_MANAGER_PATH}';
        import { RPC_CHANNELS } from '@craft-agent/shared/protocol';
        const root = ${JSON.stringify(projectRoot)};
        const configPath = join(root, 'automations.json');
        const original = Buffer.from(
          ' { "description": "config-write-test", "automations": { "LabelAdd": [ { "name": "Original", "actions": ' +
          '[{"type":"prompt","prompt":"original rule"}] } ] } }\\r\\n',
        );
        let manager = new SessionManager();
        const handlers = new Map();
        const logger = { info() {}, warn() {}, error() {}, debug() {} };
        const registerHandlers = () => {
          registerAutomationsHandlers({ handle: (channel, handler) => handlers.set(channel, handler) }, {
            platform: { logger }, sessionManager: manager,
          });
        };
        registerHandlers();
        const invoke = (action, ...args) => {
          const handler = handlers.get(RPC_CHANNELS.automations[action]);
          if (action === 'DELETE') {
            const item = JSON.parse(fs.readFileSync(configPath, 'utf-8')).automations.LabelAdd[0];
            return handler(null, 'project-1', { event: 'LabelAdd', id: item.id, snapshot: JSON.stringify(item) });
          }
          return handler(null, 'project-1', 'LabelAdd', 0, ...args);
        };
        const writeSync = fs.writeFileSync;
        const writeAsync = fsPromises.writeFile;
        writeSync(configPath, original, { mode: 0o600 });
        const mode = fs.statSync(configPath).mode & 0o777;
        const interrupted = new Error('ENOSPC: injected after writing a partial config');
        let writeFailures = 0;
        const syncSpy = spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
          if (target !== configPath && !String(data).includes('config-write-test')) {
            return writeSync(target, data, options);
          }
          writeSync(target, '{', options);
          writeFailures += 1;
          throw interrupted;
        });
        const asyncSpy = spyOn(fsPromises, 'writeFile').mockImplementation(async (target, data, options) => {
          if (target !== configPath) return writeAsync(target, data, options);
          await writeAsync(target, '{', options);
          writeFailures += 1;
          throw interrupted;
        });
        const intact = () => fs.readFileSync(configPath).equals(original);
        const matcher = host => host.automationSystems.get(root)?.getConfig()?.automations.LabelAdd?.[0];
        const mutations = [];
        let startup;
        let reload;
        try {
          for (const [action, ...args] of [['SET_ENABLED', false], ['DUPLICATE'], ['DELETE']]) {
            // Exercise deletion with a persisted ID and keep startup and reload fixtures ID-less for backfill.
            const before = action === 'DELETE'
              ? Buffer.from(original.toString().replace('"name":', '"id": "abcdef", "name":'))
              : original;
            writeSync(configPath, before);
            const rejected = await invoke(action, ...args).then(() => false, error => error === interrupted);
            mutations.push({ rejected, intact: fs.readFileSync(configPath).equals(before) });
          }
          writeSync(configPath, original);
          manager.setupConfigWatcher(root, 'project-1');
          startup = { intact: intact(), prompt: matcher(manager)?.actions[0]?.prompt };
          writeSync(configPath, original);
          reload = {
            success: manager.automationSystems.get(root)?.reloadConfig().success,
            intact: intact(),
          };
        } finally {
          syncSpy.mockRestore();
          asyncSpy.mockRestore();
          manager.cleanup();
        }
        const leftoverConfigFiles = fs.readdirSync(root).filter(name => name.startsWith('automations.json.'));
        manager = new SessionManager();
        registerHandlers();
        manager.setupConfigWatcher(root, 'project-1');
        const restartedPrompt = matcher(manager)?.actions[0]?.prompt;
        const rawMatchers = () => JSON.parse(fs.readFileSync(configPath, 'utf-8')).automations.LabelAdd;
        // Every saved mutation must reach the rules the Host is running, not only the file.
        const hostRuns = async expected => {
          const live = () => manager.automationSystems.get(root)?.getConfig()?.automations.LabelAdd ?? [];
          for (let attempt = 0; attempt < 100 && !expected(live()); attempt += 1) await Bun.sleep(20);
          return expected(live());
        };
        const backfilledId = restartedPrompt ? rawMatchers()?.[0]?.id : undefined;
        let normal;
        try {
          if (backfilledId) {
            await invoke('SET_ENABLED', false);
            const disabled = rawMatchers()[0].enabled === false
              && await hostRuns(live => live[0]?.enabled === false);
            await invoke('SET_ENABLED', true);
            const enabled = !Object.hasOwn(rawMatchers()[0], 'enabled')
              && await hostRuns(live => live.length === 1 && live[0].enabled !== false);
            await invoke('DUPLICATE');
            const [first, copy] = rawMatchers();
            const hostDuplicated = await hostRuns(live => live.length === 2 && live[1].id === copy.id);
            await invoke('DELETE');
            normal = {
              disabled, enabled,
              copyName: copy.name,
              distinctId: first.id === backfilledId && first.id !== copy.id,
              keptCopy: rawMatchers().length === 1 && rawMatchers()[0].id === copy.id,
              hostDuplicated,
              hostDeleted: await hostRuns(live => live.length === 1 && live[0].id === copy.id),
            };
          }
        } finally {
          manager.cleanup();
        }
        console.log('AUTOMATION_CONFIG_WRITE=' + JSON.stringify({
          mutations, startup, reload, writeFailures, leftoverConfigFiles, restartedPrompt, backfilledId,
          normal,
          modePreserved: (fs.statSync(configPath).mode & 0o777) === mode,
        }));
      `)
      expect(result).toEqual({
        mutations: Array.from({ length: 3 }, () => ({ rejected: true, intact: true })),
        startup: { intact: true, prompt: 'original rule' },
        reload: { success: true, intact: true },
        writeFailures: 5,
        leftoverConfigFiles: [],
        restartedPrompt: 'original rule',
        backfilledId: expect.stringMatching(/^[a-f0-9]{6}$/),
        normal: {
          disabled: true,
          enabled: true,
          copyName: 'Original Copy',
          distinctId: true,
          keptCopy: true,
          hostDuplicated: true,
          hostDeleted: true,
        },
        modePreserved: true,
      })
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('drains an accepted test webhook before Host revocation returns', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-automation-webhook-lifecycle-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    mkdirSync(join(projectRoot, '.craft-agent'), { recursive: true })
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(projectRoot, '.craft-agent', 'config.json'), JSON.stringify({
      id: 'directory-id', name: 'Project', slug: 'project', createdAt: 1, updatedAt: 1,
    }))
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [{
        id: 'project-1', name: 'Project', slug: 'project', rootPath: projectRoot,
        createdAt: 1, directoryConfigId: 'directory-id', automationsEnabled: true,
      }],
      activeWorkspaceId: 'project-1', activeSessionId: null,
    }))

    try {
      const result = runIsolatedJson(configDir, 'AUTOMATION_WEBHOOK_LIFECYCLE', `
          import { registerAutomationsHandlers } from '${AUTOMATIONS_HANDLER_PATH}';
          import { SessionManager } from '${SESSION_MANAGER_PATH}';
          import { RPC_CHANNELS } from '@craft-agent/shared/protocol';
          const handlers = new Map();
          const manager = new SessionManager();
          const logger = { info() {}, warn() {}, error() {}, debug() {} };
          registerAutomationsHandlers(
            { handle: (channel, handler) => handlers.set(channel, handler), push() {} },
            { platform: { logger }, sessionManager: manager },
          );
          let markFetchStarted;
          let finishFetch;
          const fetchStarted = new Promise(resolve => { markFetchStarted = resolve; });
          const fetchGate = new Promise(resolve => { finishFetch = resolve; });
          let fetchCount = 0;
          globalThis.fetch = async () => {
            fetchCount += 1;
            markFetchStarted();
            await fetchGate;
            return new Response('ok', { status: 200 });
          };

          const testing = handlers.get(RPC_CHANNELS.automations.TEST)(null, {
            workspaceId: 'project-1',
            actions: [{ type: 'webhook', url: 'https://example.test/hook' }],
          });
          await fetchStarted;
          const revoking = manager.updateProjectHostSetting(
            'project-1', 'automationsEnabled', false,
          );
          const stateBeforeRelease = await Promise.race([
            revoking.then(() => 'revoked'),
            Bun.sleep(100).then(() => 'blocked'),
          ]);
          finishFetch();
          await testing;
          await revoking;
          const enabled = manager.getWorkspaces()[0].automationsEnabled;
          manager.cleanup();
          console.log('AUTOMATION_WEBHOOK_LIFECYCLE=' + JSON.stringify({
            stateBeforeRelease, fetchCount, enabled,
          }));
        `)
      expect(result).toEqual({
        stateBeforeRelease: 'blocked',
        fetchCount: 1,
        enabled: false,
      })
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('does not read or mutate automation config and history through Project symlinks', () => {
    const parent = mkdtempSync(join(tmpdir(), 'storyflow-automation-storage-boundary-'))
    const configDir = join(parent, 'host')
    const projectRoot = join(parent, 'project')
    const outsideRoot = join(parent, 'outside')
    mkdirSync(join(projectRoot, '.craft-agent'), { recursive: true })
    mkdirSync(configDir, { recursive: true })
    mkdirSync(outsideRoot, { recursive: true })
    writeFileSync(join(projectRoot, '.craft-agent', 'config.json'), JSON.stringify({
      id: 'directory-id', name: 'Project', slug: 'project', createdAt: 1, updatedAt: 1,
    }))
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [{
        id: 'project-1', name: 'Project', slug: 'project', rootPath: projectRoot,
        createdAt: 1, directoryConfigId: 'directory-id', automationsEnabled: true,
      }],
      activeWorkspaceId: 'project-1', activeSessionId: null,
    }))
    const outsideConfig = join(outsideRoot, 'automations.json')
    const outsideHistory = join(outsideRoot, 'automations-history.jsonl')
    const configSentinel = JSON.stringify({ automations: { LabelAdd: [{ id: 'secret', enabled: true }] } })
    const historySentinel = `${JSON.stringify({ id: 'secret', ts: 1, ok: true })}\n`
    writeFileSync(outsideConfig, configSentinel)
    writeFileSync(outsideHistory, historySentinel)
    symlinkSync(outsideConfig, join(projectRoot, 'automations.json'))
    symlinkSync(outsideHistory, join(projectRoot, 'automations-history.jsonl'))

    try {
      const result = runIsolatedJson(configDir, 'AUTOMATION_STORAGE_BOUNDARY', `
          import { registerAutomationsHandlers } from '${AUTOMATIONS_HANDLER_PATH}';
          import { SessionManager } from '${SESSION_MANAGER_PATH}';
          import { RPC_CHANNELS } from '@craft-agent/shared/protocol';
          const handlers = new Map();
          const manager = new SessionManager();
          const logger = { info() {}, warn() {}, error() {}, debug() {} };
          registerAutomationsHandlers(
            { handle: (channel, handler) => handlers.set(channel, handler), push() {} },
            { platform: { logger }, sessionManager: manager },
          );
          const getError = await handlers.get(RPC_CHANNELS.automations.GET)(null, 'project-1')
            .then(() => null, error => error.message);
          const mutateError = await handlers.get(RPC_CHANNELS.automations.SET_ENABLED)(
            null, 'project-1', 'LabelAdd', 0, false,
          ).then(() => null, error => error.message);
          const history = await handlers.get(RPC_CHANNELS.automations.GET_HISTORY)(
            null, 'project-1', 'secret', 20,
          );
          const last = await handlers.get(RPC_CHANNELS.automations.GET_LAST_EXECUTED)(
            null, 'project-1',
          );
          manager.cleanup();
          console.log('AUTOMATION_STORAGE_BOUNDARY=' + JSON.stringify({
            getError, mutateError, history, last,
          }));
        `)
      expect(result).toEqual({
        getError: expect.stringContaining('symbolic link'),
        mutateError: expect.stringContaining('symbolic link'),
        history: [],
        last: {},
      })
      expect(readFileSync(outsideConfig, 'utf-8')).toBe(configSentinel)
      expect(readFileSync(outsideHistory, 'utf-8')).toBe(historySentinel)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })
})

describe('Project Automation execution history', () => {
  const previous = { id: 'matcher', ts: 1, ok: true }
  const next = { id: 'matcher', ts: 2, ok: true }

  it.each([
    { name: 'a partial tail', tail: '{"partial":', expected: [next] },
    { name: 'a complete tail without a newline', tail: JSON.stringify(previous), expected: [next, previous] },
  ])('returns the appended history after $name', async ({ tail, expected }) => {
    const rootPath = mkdtempSync(join(tmpdir(), 'storyflow-automation-history-'))
    try {
      writeFileSync(join(rootPath, AUTOMATIONS_HISTORY_FILE), tail)
      const handlers = new Map<string, HandlerFn>()
      registerAutomationsHandlers(
        {
          handle: (channel, handler) => { handlers.set(channel, handler) },
          push() {},
          async invokeClient() { return undefined },
        },
        {
          platform: { logger: {} },
          sessionManager: { withProjectLifecycle: (_id: string, run: (workspace: { rootPath: string }) => unknown) => run({ rootPath }) },
        } as Parameters<typeof registerAutomationsHandlers>[1],
      )

      await appendAutomationHistoryEntry(rootPath, next)

      const context = { clientId: 'test', workspaceId: 'project', webContentsId: null }
      expect(await handlers.get(RPC_CHANNELS.automations.GET_HISTORY)?.(context, 'project', next.id)).toEqual(expected)
    } finally {
      rmSync(rootPath, { recursive: true, force: true })
    }
  })
})
