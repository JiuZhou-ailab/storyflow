/**
 * Tests for browser tool permission handling across permission modes.
 *
 * browser_tool should be allowed in safe/Explore mode because it is
 * an interactive browsing operation and does not mutate local files/system state.
 */
import { describe, it, expect } from 'bun:test';
import { shouldAllowToolInMode } from '../../agent/mode-manager.ts';

const browserToolNames = [
  'browser_tool',
  'mcp__session__browser_tool',
  // Legacy alias compatibility (older sessions/tests)
  'browser_snapshot',
  'browser_open',
  'mcp__session__browser_snapshot',
  'mcp__session__browser_open',
] as const;

describe('browser tools permission mode handling', () => {
  it('blocks uploads in Explore, including argument arrays and batches', () => {
    for (const name of ['browser_tool', 'mcp__session__browser_tool', 'session__browser_tool']) {
      for (const command of ['upload @e1 /file', ['UPLOAD', '@e1', '/file'], 'snapshot; "upload" @e1 /file']) {
        expect(shouldAllowToolInMode(name, { command }, 'safe').allowed).toBe(false);
        expect(shouldAllowToolInMode(name, { command }, 'ask').allowed).toBe(true);
        expect(shouldAllowToolInMode(name, { command }, 'allow-all').allowed).toBe(true);
      }
      expect(shouldAllowToolInMode(name, { command: 'fill @e1 "text; upload"' }, 'safe').allowed).toBe(true);
    }
  });

  it('allows browser_tool in safe mode', () => {
    for (const toolName of browserToolNames) {
      const result = shouldAllowToolInMode(toolName, {}, 'safe');
      expect(result.allowed).toBe(true);
    }
  });

  it('allows browser_tool in ask mode without requiring permission', () => {
    for (const toolName of browserToolNames) {
      const result = shouldAllowToolInMode(toolName, {}, 'ask');
      expect(result.allowed).toBe(true);
      if (result.allowed) {
        expect(result.requiresPermission).toBeFalsy();
      }
    }
  });

  it('allows browser_tool in allow-all mode', () => {
    for (const toolName of browserToolNames) {
      const result = shouldAllowToolInMode(toolName, {}, 'allow-all');
      expect(result.allowed).toBe(true);
    }
  });
});
