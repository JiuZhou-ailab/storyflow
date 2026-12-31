import { expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { annotateMacManifest } from './build/macos-update-manifest';

const shell = Bun.which('pwsh') ?? Bun.which('powershell');

test.skipIf(!shell)('Windows installer selects the matching electron-builder file', () => {
  // Allow for PowerShell cold starts in CI and terminate a hung process before the test deadline.
  execFileSync(shell!, ['-NoProfile', '-NonInteractive', '-File', join(import.meta.dir, 'install-app.test.ps1')], {
    timeout: 50_000,
    killSignal: 'SIGKILL',
  });
}, 60_000);

// Stop at the artifact request. No real network, filesystem or installer access.
test.skipIf(process.platform === 'win32').each([
  ['x86_64', '0', false],
  ['amd64', 'unknown', false],
  ['x86_64', '1', true],
  ['arm64', '0', true],
] as const)('Mac installer on %s with translated=%s', (machine, translated, supported) => {
  const result = spawnSync('bash', ['-c', `
    PATH=/usr/bin:/bin
    uname() { if [ "$1" = -s ]; then echo Darwin; else echo "$MACHINE"; fi; }
    sysctl() { [ "$TRANSLATED" != unknown ] || return 1; echo "$TRANSLATED"; }
    sw_vers() { echo 15.0; }
    mkdir() { echo mkdir >&2; }
    rm() { :; }
    curl() {
      for url in "$@"; do :; done
      echo "request $url" >&2
      case "$url" in
        */latest-mac.yml) echo "$MANIFEST" ;;
        *) return 1 ;;
      esac
    }
    source "$1"
  `, 'bash', join(import.meta.dir, 'install-app.sh')], {
    encoding: 'utf8',
    env: {
      MACHINE: machine, TRANSLATED: translated,
      STORYFLOW_DOWNLOAD_BASE_URL: 'https://example.invalid',
      MANIFEST: annotateMacManifest(readFileSync(
        join(import.meta.dir, 'build/fixtures/macos-update/v0.26.11/latest-mac-arm64.yml'), 'utf8',
      )),
    },
  });
  expect(result.status).toBe(1);
  if (supported) {
    expect(result.stderr.trim().split('\n')).toEqual([
      'mkdir', 'mkdir', 'request https://example.invalid/latest-mac.yml',
      'request https://example.invalid/Storyflow-arm64.zip',
    ]);
    expect(result.stdout).toContain('Download failed');
  } else {
    expect(result.stdout).toContain('Intel Macs are no longer supported');
    expect(result.stdout).not.toContain('http');
    expect(result.stderr).toBe('');
  }
});
