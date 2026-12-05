/**
 * Tests for AutomationSystem facade
 */

import { describe, it, expect, beforeEach, afterEach, jest, spyOn } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AutomationSystem, type SessionMetadataSnapshot } from './automation-system.ts';
import { AUTOMATIONS_CONFIG_FILE } from './constants.ts';

describe('AutomationSystem', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'automation-system-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('runs a queued scheduler rule once using its original cron and time window', async () => {
    writeFileSync(join(tempDir, AUTOMATIONS_CONFIG_FILE), JSON.stringify({
      automations: {
        SchedulerTick: [
          { cron: '0 9 * * *', timezone: 'UTC', actions: [{ type: 'prompt', prompt: 'first' }] },
          {
            cron: '1 9 * * *',
            timezone: 'UTC',
            conditions: [{ condition: 'time', after: '09:01', before: '09:02' }],
            actions: [{ type: 'prompt', prompt: 'second' }],
          },
        ],
      },
    }));

    const realSetImmediate = setImmediate;
    jest.useFakeTimers({ now: new Date('2026-02-10T08:59:59Z') });
    const first = Promise.withResolvers<void>();
    const prompts: string[] = [];
    const system = new AutomationSystem({
      workspaceRootPath: tempDir,
      workspaceId: 'test-workspace',
      enableScheduler: true,
      onPromptsReady: async (pending) => {
        for (const { prompt } of pending) {
          prompts.push(prompt);
          if (prompt === 'first') await first.promise;
        }
      },
    });

    try {
      jest.advanceTimersByTime(1_000); // 09:00
      expect(prompts).toEqual(['first']);
      jest.advanceTimersByTime(60_000); // 09:01, first is still running
      jest.advanceTimersByTime(60_000); // 09:02, second rule's time window has closed
      expect(prompts).toEqual(['first']);

      first.resolve();
      await new Promise<void>(resolve => realSetImmediate(resolve));
      expect(prompts).toEqual(['first', 'second']);

      jest.advanceTimersByTime(60_000); // 09:03
      await new Promise<void>(resolve => realSetImmediate(resolve));
      expect(prompts).toEqual(['first', 'second']);
    } finally {
      first.resolve();
      await system.dispose();
      jest.useRealTimers();
    }
  });

  describe('constructor', () => {
    it('should create an AutomationSystem without automations.json', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      expect(system.isDisposed()).toBe(false);
      expect(system.getConfig()).toEqual({ automations: {} });

      await system.dispose();
    });

    it('should stay idle without automations.json even when scheduler is enabled', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
        enableScheduler: true,
      });

      expect(system.isSchedulerRunning()).toBe(false);

      await system.updateSessionMetadata('session-1', {
        labels: ['queued'],
      });
      await system.dispose();

      expect(existsSync(join(tempDir, 'events.jsonl'))).toBe(false);
    });

    it('should start and stop scheduler as SchedulerTick automations appear and disappear', async () => {
      const configPath = join(tempDir, AUTOMATIONS_CONFIG_FILE);
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
        enableScheduler: true,
      });

      expect(system.isSchedulerRunning()).toBe(false);

      writeFileSync(configPath, JSON.stringify({
        automations: {
          SchedulerTick: [
            {
              cron: '* * * * *',
              actions: [{ type: 'prompt', prompt: 'tick' }],
            },
          ],
        },
      }));

      const enabled = system.reloadConfig();
      expect(enabled.success).toBe(true);
      expect(enabled.automationCount).toBe(1);
      expect(system.isSchedulerRunning()).toBe(true);

      unlinkSync(configPath);
      const disabled = system.reloadConfig();
      expect(disabled.success).toBe(true);
      expect(disabled.automationCount).toBe(0);
      expect(system.isSchedulerRunning()).toBe(false);

      await system.dispose();
    });

    it('should load automations.json if present', async () => {
      writeFileSync(join(tempDir, AUTOMATIONS_CONFIG_FILE), JSON.stringify({
        automations: {
          LabelAdd: [
            {
              matcher: 'test',
              actions: [{ type: 'prompt', prompt: 'echo hello' }],
            },
          ],
        },
      }));

      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      const config = system.getConfig();
      expect(config?.automations.LabelAdd).toHaveLength(1);

      await system.dispose();
    });

    it('does not load automations through a Project-internal config symlink', async () => {
      const outsideDir = mkdtempSync(join(tmpdir(), 'automation-system-outside-'));
      const outsideConfig = join(outsideDir, AUTOMATIONS_CONFIG_FILE);
      writeFileSync(outsideConfig, JSON.stringify({
        automations: {
          LabelAdd: [{ actions: [{ type: 'prompt', prompt: 'outside' }] }],
        },
      }));
      symlinkSync(outsideConfig, join(tempDir, AUTOMATIONS_CONFIG_FILE));

      try {
        const system = new AutomationSystem({
          workspaceRootPath: tempDir,
          workspaceId: 'test-workspace',
        });
        expect(system.getConfig()).toEqual({ automations: {} });
        await system.dispose();
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    });

    it('should handle invalid automations.json gracefully', async () => {
      writeFileSync(join(tempDir, AUTOMATIONS_CONFIG_FILE), 'invalid json');

      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      expect(system.getConfig()).toEqual({ automations: {} });

      await system.dispose();
    });

    it('should preserve thinkingLevel on prompt actions through load', async () => {
      writeFileSync(join(tempDir, AUTOMATIONS_CONFIG_FILE), JSON.stringify({
        automations: {
          LabelAdd: [
            {
              matcher: 'review',
              actions: [{
                type: 'prompt',
                prompt: 'Audit changes',
                llmConnection: 'anthropic',
                model: 'claude-opus-4-7',
                thinkingLevel: 'high',
              }],
            },
          ],
        },
      }));

      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      const config = system.getConfig();
      const action = config?.automations.LabelAdd?.[0]?.actions[0];
      expect(action).toMatchObject({
        type: 'prompt',
        thinkingLevel: 'high',
      });

      await system.dispose();
    });

    it('should reject semantically invalid conditions at load time', async () => {
      writeFileSync(join(tempDir, AUTOMATIONS_CONFIG_FILE), JSON.stringify({
        automations: {
          LabelAdd: [
            {
              conditions: [{ condition: 'time', after: '25:99' }],
              actions: [{ type: 'prompt', prompt: 'echo hello' }],
            },
          ],
        },
      }));

      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      expect(system.getConfig()).toEqual({ automations: {} });

      await system.dispose();
    });
  });

  describe('reloadConfig', () => {
    it('should reload automations.json', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      expect(system.getConfig()).toEqual({ automations: {} });

      // Create automations.json
      writeFileSync(join(tempDir, AUTOMATIONS_CONFIG_FILE), JSON.stringify({
        automations: {
          LabelAdd: [
            {
              matcher: 'test',
              actions: [{ type: 'prompt', prompt: 'echo hello' }],
            },
          ],
        },
      }));

      const result = system.reloadConfig();
      expect(result.success).toBe(true);
      expect(result.automationCount).toBe(1);
      expect(system.getConfig()?.automations.LabelAdd).toHaveLength(1);

      await system.dispose();
    });

    it('should recreate handlers after automations.json is removed and restored', async () => {
      const configPath = join(tempDir, AUTOMATIONS_CONFIG_FILE);
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      writeFileSync(configPath, JSON.stringify({
        automations: {
          LabelAdd: [
            {
              matcher: 'active',
              actions: [{ type: 'prompt', prompt: 'label added' }],
            },
          ],
        },
      }));

      expect(system.reloadConfig().automationCount).toBe(1);

      unlinkSync(configPath);
      expect(system.reloadConfig().automationCount).toBe(0);

      writeFileSync(configPath, JSON.stringify({
        automations: {
          LabelAdd: [
            {
              matcher: 'active',
              actions: [{ type: 'prompt', prompt: 'label added again' }],
            },
          ],
        },
      }));

      expect(system.reloadConfig().automationCount).toBe(1);
      await system.updateSessionMetadata('session-1', { labels: ['active'] });
      await system.dispose();

      const events = readFileSync(join(tempDir, 'events.jsonl'), 'utf-8');
      expect(events).toContain('"type":"LabelAdd"');
    });

    it('should return errors for invalid config', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      // Invalid JSON structure (actions must have at least one action)
      writeFileSync(join(tempDir, AUTOMATIONS_CONFIG_FILE), JSON.stringify({
        automations: {
          LabelAdd: [
            { matcher: 'test', actions: 'not-an-array' }, // Invalid: actions should be an array
          ],
        },
      }));

      const result = system.reloadConfig();
      expect(result.success).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);

      await system.dispose();
    });

    it('should return errors for semantically invalid conditions', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      writeFileSync(join(tempDir, AUTOMATIONS_CONFIG_FILE), JSON.stringify({
        automations: {
          LabelAdd: [
            {
              conditions: [{ condition: 'time', before: '99:00' }],
              actions: [{ type: 'prompt', prompt: 'echo hello' }],
            },
          ],
        },
      }));

      const result = system.reloadConfig();
      expect(result.success).toBe(false);
      expect(result.errors.some(e => e.includes('Invalid time value'))).toBe(true);

      await system.dispose();
    });

    it('should ignore unknown event types with warning', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      // Unknown events are filtered out with a warning, not an error
      writeFileSync(join(tempDir, AUTOMATIONS_CONFIG_FILE), JSON.stringify({
        automations: {
          UnknownEvent: [
            { matcher: 'test', actions: [{ type: 'prompt', prompt: 'echo test' }] },
          ],
        },
      }));

      const result = system.reloadConfig();
      expect(result.success).toBe(true); // Unknown events are ignored, not errors
      expect(result.automationCount).toBe(0); // No valid actions

      await system.dispose();
    });
  });

  describe('getMatchersForEvent', () => {
    it('should return matchers for configured events', async () => {
      writeFileSync(join(tempDir, AUTOMATIONS_CONFIG_FILE), JSON.stringify({
        automations: {
          LabelAdd: [
            { matcher: 'test1', actions: [{ type: 'prompt', prompt: 'echo 1' }] },
            { matcher: 'test2', actions: [{ type: 'prompt', prompt: 'echo 2' }] },
          ],
        },
      }));

      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      const matchers = system.getMatchersForEvent('LabelAdd');
      expect(matchers).toHaveLength(2);
      expect(matchers[0]?.matcher).toBe('test1');

      await system.dispose();
    });

    it('should return empty array for unconfigured events', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      const matchers = system.getMatchersForEvent('LabelAdd');
      expect(matchers).toEqual([]);

      await system.dispose();
    });
  });

  describe('updateSessionMetadata', () => {
    it('should emit PermissionModeChange event', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      const emitSpy = spyOn(system.eventBus, 'emit');

      const events = await system.updateSessionMetadata('session-1', {
        permissionMode: 'execute',
      });

      expect(events).toContain('PermissionModeChange');
      expect(emitSpy).toHaveBeenCalledWith('PermissionModeChange', expect.objectContaining({
        sessionId: 'session-1',
        oldMode: '',
        newMode: 'execute',
      }));

      await system.dispose();
    });

    it('should emit LabelAdd event for new labels', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      const emitSpy = spyOn(system.eventBus, 'emit');

      const events = await system.updateSessionMetadata('session-1', {
        labels: ['label-1', 'label-2'],
      });

      expect(events).toContain('LabelAdd');
      expect(emitSpy).toHaveBeenCalledWith('LabelAdd', expect.objectContaining({
        label: 'label-1',
      }));
      expect(emitSpy).toHaveBeenCalledWith('LabelAdd', expect.objectContaining({
        label: 'label-2',
      }));

      await system.dispose();
    });

    it('should emit LabelRemove event for removed labels', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      // Set initial state
      system.setInitialSessionMetadata('session-1', {
        labels: ['label-1', 'label-2'],
      });

      const emitSpy = spyOn(system.eventBus, 'emit');

      const events = await system.updateSessionMetadata('session-1', {
        labels: ['label-1'], // label-2 removed
      });

      expect(events).toContain('LabelRemove');
      expect(emitSpy).toHaveBeenCalledWith('LabelRemove', expect.objectContaining({
        label: 'label-2',
      }));

      await system.dispose();
    });

    it('should emit FlagChange event', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      const emitSpy = spyOn(system.eventBus, 'emit');

      const events = await system.updateSessionMetadata('session-1', {
        isFlagged: true,
      });

      expect(events).toContain('FlagChange');
      expect(emitSpy).toHaveBeenCalledWith('FlagChange', expect.objectContaining({
        isFlagged: true,
      }));

      await system.dispose();
    });

    it('should emit SessionStatusChange event', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      system.setInitialSessionMetadata('session-1', {
        sessionStatus: 'todo',
      });

      const emitSpy = spyOn(system.eventBus, 'emit');

      const events = await system.updateSessionMetadata('session-1', {
        sessionStatus: 'done',
      });

      expect(events).toContain('SessionStatusChange');
      expect(emitSpy).toHaveBeenCalledWith('SessionStatusChange', expect.objectContaining({
        oldState: 'todo',
        newState: 'done',
      }));

      await system.dispose();
    });

    it('should not emit events when metadata unchanged', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      system.setInitialSessionMetadata('session-1', {
        permissionMode: 'explore',
        labels: ['label-1'],
        isFlagged: false,
      });

      const emitSpy = spyOn(system.eventBus, 'emit');

      const events = await system.updateSessionMetadata('session-1', {
        permissionMode: 'explore',
        labels: ['label-1'],
        isFlagged: false,
      });

      expect(events).toEqual([]);
      expect(emitSpy).not.toHaveBeenCalled();

      await system.dispose();
    });

    it('should update stored metadata', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      await system.updateSessionMetadata('session-1', {
        permissionMode: 'execute',
        labels: ['label-1'],
      });

      const stored = system.getSessionMetadata('session-1');
      expect(stored?.permissionMode).toBe('execute');
      expect(stored?.labels).toEqual(['label-1']);

      await system.dispose();
    });
  });

  describe('removeSessionMetadata', () => {
    it('should remove stored metadata', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      system.setInitialSessionMetadata('session-1', {
        permissionMode: 'explore',
      });

      expect(system.getSessionMetadata('session-1')).toBeDefined();

      system.removeSessionMetadata('session-1');

      expect(system.getSessionMetadata('session-1')).toBeUndefined();

      await system.dispose();
    });
  });

  describe('emitLabelConfigChange', () => {
    it('should emit LabelConfigChange event', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      const emitSpy = spyOn(system.eventBus, 'emit');

      await system.emitLabelConfigChange();

      expect(emitSpy).toHaveBeenCalledWith('LabelConfigChange', expect.objectContaining({
        workspaceId: 'test-workspace',
      }));

      await system.dispose();
    });
  });

  describe('executeAgentEvent', () => {
    it('should match agent events when matcher and conditions pass', async () => {
      writeFileSync(join(tempDir, AUTOMATIONS_CONFIG_FILE), JSON.stringify({
        automations: {
          PreToolUse: [
            {
              matcher: '^Bash$',
              conditions: [{ condition: 'state', field: 'hook_event_name', value: 'PreToolUse' }],
              actions: [{ type: 'prompt', prompt: 'check this' }],
            },
          ],
        },
      }));

      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      const matched = await system.executeAgentEvent('PreToolUse', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'echo hi' },
      });

      expect(matched).toBe(1);
      await system.dispose();
    });

    it('should not match agent events when conditions fail', async () => {
      writeFileSync(join(tempDir, AUTOMATIONS_CONFIG_FILE), JSON.stringify({
        automations: {
          PreToolUse: [
            {
              matcher: '^Bash$',
              conditions: [{ condition: 'state', field: 'hook_event_name', value: 'PostToolUse' }],
              actions: [{ type: 'prompt', prompt: 'check this' }],
            },
          ],
        },
      }));

      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      const matched = await system.executeAgentEvent('PreToolUse', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'echo hi' },
      });

      expect(matched).toBe(0);
      await system.dispose();
    });
  });

  describe('buildAgentAutomationMatchers', () => {
    it('should return empty object (command execution removed)', async () => {
      writeFileSync(join(tempDir, AUTOMATIONS_CONFIG_FILE), JSON.stringify({
        automations: {
          PreToolUse: [
            { matcher: 'Bash', actions: [{ type: 'prompt', prompt: 'check this' }] },
          ],
        },
      }));

      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      const result = system.buildAgentAutomationMatchers();
      expect(result).toEqual({});

      await system.dispose();
    });
  });

  describe('dispose', () => {
    it('should wait for an in-flight async prompt callback', async () => {
      writeFileSync(join(tempDir, AUTOMATIONS_CONFIG_FILE), JSON.stringify({
        automations: {
          LabelAdd: [
            {
              matcher: 'test-label',
              actions: [{ type: 'prompt', prompt: 'echo hello' }],
            },
          ],
        },
      }));

      let markCallbackStarted!: () => void;
      let releaseCallback!: () => void;
      const callbackStarted = new Promise<void>((resolve) => {
        markCallbackStarted = resolve;
      });
      const callbackBlocked = new Promise<void>((resolve) => {
        releaseCallback = resolve;
      });
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
        onPromptsReady: async () => {
          markCallbackStarted();
          await callbackBlocked;
        },
      });

      const emitPromise = system.emit('LabelAdd', {
        sessionId: 'session-1',
        workspaceId: 'test-workspace',
        timestamp: Date.now(),
        label: 'test-label',
      });
      await callbackStarted;

      const disposePromise = system.dispose();
      const disposition = await Promise.race([
        disposePromise.then(() => 'disposed' as const),
        new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 20)),
      ]);

      try {
        expect(disposition).toBe('waiting');
      } finally {
        releaseCallback();
        await Promise.all([emitPromise, disposePromise]);
      }
    });

    it('should clean up all resources', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      system.setInitialSessionMetadata('session-1', { permissionMode: 'explore' });

      await system.dispose();

      expect(system.isDisposed()).toBe(true);
      expect(system.eventBus.isDisposed()).toBe(true);
      expect(system.getSessionMetadata('session-1')).toBeUndefined();
    });

    it('should be idempotent', async () => {
      const system = new AutomationSystem({
        workspaceRootPath: tempDir,
        workspaceId: 'test-workspace',
      });

      await system.dispose();
      await system.dispose(); // Should not throw
      expect(system.isDisposed()).toBe(true);
    });
  });
});
