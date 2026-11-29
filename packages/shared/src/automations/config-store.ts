// input: A Project root and the next automations configuration
// output: Replacement of the existing automations.json or a write error
// pos: Persistence boundary shared by Host mutations and matcher ID backfill

import { accessSync, constants } from 'node:fs';
import { replaceProtectedFileSync } from '../utils/protected-replacement.ts';
import { resolveAutomationOwnedPath, resolveAutomationsConfigPath } from './resolve-config-path.ts';

export function replaceAutomationsConfigSync(workspaceRoot: string, config: unknown): void {
  const configPath = resolveAutomationOwnedPath(workspaceRoot, resolveAutomationsConfigPath(workspaceRoot));
  // A directory rename could otherwise replace a read-only config.
  accessSync(configPath, constants.W_OK);
  const mismatch = replaceProtectedFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
  if (mismatch) throw new Error(`Cannot replace ${configPath}: ${mismatch}`);
}
