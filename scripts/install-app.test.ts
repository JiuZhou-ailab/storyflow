import { test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const shell = Bun.which('pwsh') ?? Bun.which('powershell');

test.skipIf(!shell)('Windows installer selects the matching electron-builder file', () => {
  // Allow for PowerShell cold starts in CI and terminate a hung process before the test deadline.
  execFileSync(shell!, ['-NoProfile', '-NonInteractive', '-File', join(import.meta.dir, 'install-app.test.ps1')], {
    timeout: 50_000,
    killSignal: 'SIGKILL',
  });
}, 60_000);
