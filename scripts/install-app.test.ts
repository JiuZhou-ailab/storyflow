import { test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const shell = Bun.which('pwsh') ?? Bun.which('powershell');

test.skipIf(!shell)('Windows installer selects the matching electron-builder file', () => {
  execFileSync(shell!, ['-NoProfile', '-NonInteractive', '-File', join(import.meta.dir, 'install-app.test.ps1')]);
});
