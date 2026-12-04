import { it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runIsolatedJson } from '../../sessions/isolated-test-runner'

function runWithModelRpc(script: string): void {
  const root = mkdtempSync(join(tmpdir(), 'storyflow-model-rpc-'))
  const host = join(root, 'host')
  const project = join(root, 'project')
  const workspace = { id: 'project-1', name: 'Project', slug: 'project', createdAt: 1 }
  const plan = {
    slug: 'chatgpt-plan', name: 'ChatGPT Plan', providerType: 'pi', authType: 'oauth',
    piAuthProvider: 'openai', models: ['gpt-6.2-sol'], defaultModel: 'gpt-6.2-sol', createdAt: 1,
  }
  const api = { ...plan, slug: 'openai-api', name: 'OpenAI API', authType: 'api_key' }

  try {
    mkdirSync(host)
    mkdirSync(join(project, '.craft-agent'), { recursive: true })
    writeFileSync(join(project, '.craft-agent', 'config.json'), JSON.stringify({
      ...workspace, id: 'directory-1', updatedAt: 1,
    }))
    writeFileSync(join(host, 'config.json'), JSON.stringify({
      workspaces: [{ ...workspace, rootPath: project, directoryConfigId: 'directory-1' }],
      activeWorkspaceId: workspace.id, activeSessionId: null,
      llmConnections: [plan, api], defaultLlmConnection: api.slug,
    }))
    runIsolatedJson(host, 'RESULT', `
      import assert from 'node:assert/strict';
      import { ensureConfigDir, getDefaultLlmConnection } from '@craft-agent/shared/config';
      import { RPC_CHANNELS as channels } from '@craft-agent/shared/protocol';
      import { SessionManager } from ${JSON.stringify(import.meta.resolve('../../sessions/SessionManager.ts'))};
      import { registerLlmConnectionsHandlers } from ${JSON.stringify(import.meta.resolve('./llm-connections.ts'))};
      import { registerSessionsHandlers } from ${JSON.stringify(import.meta.resolve('./sessions.ts'))};
      import { registerSettingsHandlers } from ${JSON.stringify(import.meta.resolve('./settings.ts'))};

      const plan = ${JSON.stringify(plan)};
      const api = ${JSON.stringify(api)};
      const workspaceId = ${JSON.stringify(workspace.id)};
      const ordinary = { clientId: 'ordinary', workspaceId, webContentsId: null };
      const desktop = { ...ordinary, clientId: 'desktop', desktopClient: true };
      ensureConfigDir();
      const manager = new SessionManager();
      const handlers = new Map();
      const server = { handle: (channel, handler) => handlers.set(channel, handler), push() {} };
      const deps = { sessionManager: manager, platform: {
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        getChatGptPlanAccessToken: async () => { throw new Error('Unexpected live token request'); },
      } };
      registerLlmConnectionsHandlers(server, deps);
      registerSessionsHandlers(server, deps);
      registerSettingsHandlers(server, deps);
      const invoke = (ctx, channel, ...args) => handlers.get(channel)(ctx, ...args);
      const create = (ctx, options) => invoke(ctx, channels.sessions.CREATE, workspaceId, options);
      try {
        ${script}
      } finally {
        await manager.flushAllSessions();
        manager.cleanup();
      }
      console.log('RESULT=true');
    `)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

it('ordinary RPC clients cannot list, select, or inherit the desktop subscription', () => {
  runWithModelRpc(`
    const { llmConnections, sessions, workspace } = channels;
    for (const channel of [llmConnections.LIST, llmConnections.LIST_WITH_STATUS]) {
      assert.deepEqual((await invoke(ordinary, channel)).map(c => c.slug), [api.slug]);
      assert.ok((await invoke(desktop, channel)).some(c => c.slug === plan.slug));
    }
    assert.equal(await invoke(ordinary, llmConnections.GET, plan.slug), null);
    assert.equal((await invoke(desktop, llmConnections.GET, plan.slug)).slug, plan.slug);
    for (const [channel, args] of [
      [llmConnections.SAVE, [plan]],
      [llmConnections.SET_DEFAULT, [plan.slug]],
      [llmConnections.SET_WORKSPACE_DEFAULT, [workspaceId, plan.slug]],
    ]) {
      assert.equal((await invoke(ordinary, channel, ...args)).success, false);
    }
    assert.equal(getDefaultLlmConnection(), api.slug);
    assert.equal((await invoke(desktop, workspace.SETTINGS_GET, workspaceId)).defaultLlmConnection, undefined);
    await assert.rejects(invoke(ordinary, workspace.SETTINGS_UPDATE, workspaceId, 'defaultLlmConnection', plan.slug), /desktop app/);

    await assert.rejects(create(ordinary, { llmConnection: plan.slug, creationSource: 'desktop' }), /desktop app/);
    assert.equal((await invoke(desktop, llmConnections.SET_DEFAULT, plan.slug)).success, true);
    await assert.rejects(create(ordinary), /desktop app/);
    assert.equal((await invoke(desktop, llmConnections.SET_WORKSPACE_DEFAULT, workspaceId, plan.slug)).success, true);
    assert.equal((await invoke(desktop, llmConnections.SET_DEFAULT, api.slug)).success, true);
    assert.equal((await invoke(ordinary, workspace.SETTINGS_GET, workspaceId)).defaultLlmConnection, undefined);
    await assert.rejects(create(ordinary), /desktop app/);
    assert.deepEqual(manager.getSessions(workspaceId), []);

    const ordinarySession = await create(ordinary, { llmConnection: api.slug });
    const desktopSession = await create(desktop);
    await assert.rejects(invoke(ordinary, sessions.COMMAND, ordinarySession.id, {
      type: 'setConnection', connectionSlug: plan.slug,
    }), /desktop app/);
    await assert.rejects(invoke(ordinary, sessions.SET_MODEL, ordinarySession.id, workspaceId, plan.defaultModel, plan.slug), /desktop app/);
    await assert.rejects(invoke(ordinary, sessions.SET_MODEL, desktopSession.id, workspaceId, plan.defaultModel), /desktop app/);
    assert.equal((await manager.getSession(ordinarySession.id)).llmConnection, api.slug);
    assert.equal(getDefaultLlmConnection(), api.slug);
    await invoke(desktop, sessions.SET_MODEL, desktopSession.id, workspaceId, plan.defaultModel);
    assert.equal((await manager.getSession(desktopSession.id)).llmConnection, plan.slug);
  `)
})

it('desktop subscription supports both one-shot actions without weakening API key output budgets', () => {
  runWithModelRpc(`
    const { sessions } = channels;
    manager['getOrCreateAgentLocked'] = async managed => ({
      async queryLlm(request) {
        const isSummary = request.outputSchema !== undefined;
        if (managed.llmConnection === plan.slug && request.maxTokens !== undefined) {
          throw new Error('maxTokens is not supported with a ChatGPT subscription');
        }
        if (managed.llmConnection === api.slug) assert.equal(request.maxTokens, isSummary ? 128 : 4096);
        return { text: isSummary ? '["保留故事转折"]' : 'Replacement text', status: 'completed' };
      },
    });
    for (const llmConnection of [plan.slug, api.slug]) {
      const session = await create(desktop, { llmConnection });
      const rewrite = await invoke(desktop, sessions.REWRITE_NOVEL_SELECTION, session.id, {
        filePath: 'chapter.md', relativePath: 'chapter.md', selectedText: 'Original', instruction: 'Rewrite',
      });
      assert.deepEqual(rewrite, { replacement: 'Replacement text' });
      manager['getMutableSession'](session.id).messages.push({
        id: 'commentary-1', content: 'Keep the plot twist.', role: 'assistant', timestamp: 1, isIntermediate: true,
      });
      const summary = await invoke(desktop, sessions.COMMAND, session.id, {
        type: 'summarizeTurnCommentary', messageIds: ['commentary-1'],
      });
      assert.deepEqual(summary, { commentarySummaries: [{ messageId: 'commentary-1', summary: '保留故事转折' }] });
    }
  `)
})

it('the settings RPC returns the same Azure catalog for the stored preset and the new Pi ID', () => {
  runWithModelRpc(`
    const legacy = await invoke(ordinary, channels.pi.GET_PROVIDER_MODELS, 'azure-openai-responses');
    const canonical = await invoke(ordinary, channels.pi.GET_PROVIDER_MODELS, 'azure');
    assert.ok(legacy.models.some(model => model.id === 'pi/gpt-4o'));
    assert.deepEqual(legacy, canonical);
    assert.deepEqual(await invoke(ordinary, channels.pi.GET_PROVIDER_MODELS, 'not-a-provider'), { models: [], totalCount: 0 });
  `)
})
