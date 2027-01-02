// input: Temporary package assets and a recorded GitHub CLI boundary
// output: Release receipt creation and strict artifact reuse decisions
// pos: Exercise the receipt CLI through its real write and reuse commands

import { afterAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildConfigHash } from '../release-receipt';

const root = join(import.meta.dir, '..', '..');
const temp = mkdtempSync(join(tmpdir(), 'storyflow-release-receipt-'));
const bin = join(temp, 'bin');
const assets = join(temp, 'assets');
const store = join(temp, 'release-assets');
const output = join(temp, 'output');
mkdirSync(bin);
mkdirSync(assets);
mkdirSync(store);

const gh = join(bin, 'gh');
writeFileSync(gh, `#!/usr/bin/env bash
set -euo pipefail
command=$1
subcommand=$2
if [[ "$command $subcommand" == "release view" ]]; then
  [[ "\${GH_UNAVAILABLE:-}" == 1 ]] && exit 1
  [[ "\${GH_PUBLIC:-}" == 1 ]] && { echo false; exit 0; }
  echo true
  exit 0
fi
if [[ "$command $subcommand" == "release upload" ]]; then
  [[ "\${GH_UPLOAD_FAIL:-}" == 1 ]] && exit 1
  tag=$3
  for arg in "\${@:4}"; do
    [[ "$arg" == --* ]] && continue
    cp "$arg" "$RECEIPT_STORE/$(basename "$arg")"
    printf 'UPLOAD %s %s\\n' "$tag" "$(basename "$arg")" >> "$GH_LOG"
  done
  exit 0
fi
if [[ "$command $subcommand" == "release download" ]]; then
  shift 2
  tag=$1
  shift
  dir=''
  while (($#)); do
    case "$1" in
      --dir) dir=$2; shift 2 ;;
      --pattern) cp "$RECEIPT_STORE/$2" "$dir/$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  exit 0
fi
exit 2
`, { mode: 0o755 });

const env = () => ({
  ...process.env,
  PATH: `${bin}:${process.env.PATH}`,
  HOME: join(temp, 'home'),
  CRAFT_CONFIG_DIR: join(temp, 'craft-config'),
  RECEIPT_STORE: store,
  GH_LOG: join(temp, 'gh.log'),
  GITHUB_OUTPUT: output,
  GH_REPO: 'owner/storyflow',
  RELEASE_TAG: 'v1.2.3',
  GITHUB_SHA: 'commit-1',
  CRAFT_CLIENT_AUTH_BROKER_URL: 'broker-a',
  CRAFT_CLIENT_FEISHU_APP_ID: 'feishu-a',
  CRAFT_CLIENT_NEON_AUTH_BASE_URL: 'neon-a',
  CRAFT_CLIENT_NEON_AUTH_USERNAME_EMAIL_DOMAIN: 'example-a.test',
  CRAFT_CLIENT_NEON_AUTH_SIGN_UP_ENABLED: 'false',
});

function seedPackageStore() {
  for (const file of ['Storyflow-arm64.dmg', 'Storyflow-arm64.zip', 'Storyflow-arm64.dmg.blockmap', 'Storyflow-arm64.zip.blockmap', 'latest-mac.yml', 'latest-mac-arm64.yml']) {
    writeFileSync(join(store, file), readFileSync(join(assets, file)));
  }
}

function run(args: string[], extra: Record<string, string> = {}) {
  return Bun.spawnSync(['bun', 'scripts/release-receipt.ts', ...args], {
    cwd: root,
    env: { ...env(), ...extra },
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

function writeOutput(name: string): string | undefined {
  if (!existsSync(output)) return undefined;
  return readFileSync(output, 'utf8').split('\n').find(line => line.startsWith(`${name}=`))?.slice(name.length + 1);
}

beforeEach(() => {
  rmSync(assets, { recursive: true, force: true });
  rmSync(store, { recursive: true, force: true });
  mkdirSync(assets);
  mkdirSync(store);
  rmSync(output, { force: true });
  rmSync(join(temp, 'gh.log'), { force: true });
  for (const [name, body] of [
    ['Storyflow-arm64.dmg', 'dmg'],
    ['Storyflow-arm64.zip', 'zip'],
    ['Storyflow-arm64.dmg.blockmap', 'dmg-map'],
    ['Storyflow-arm64.zip.blockmap', 'zip-map'],
    ['latest-mac.yml', 'mac'],
    ['latest-mac-arm64.yml', 'mac-arm64'],
  ]) writeFileSync(join(assets, name), body);
});

afterAll(() => rmSync(temp, { recursive: true, force: true }));

test('writes a complete receipt and reuses the exact downloaded files', () => {
  const written = run(['write', '--platform=darwin-arm64', '--assets-dir', assets]);
  expect(written.exitCode).toBe(0);
  expect(readFileSync(join(temp, 'gh.log'), 'utf8')).toContain('UPLOAD v1.2.3 storyflow-release-receipt-darwin-arm64.json');
  seedPackageStore();

  const reused = run(['reuse', '--platform=darwin-arm64']);
  expect(reused.exitCode).toBe(0);
  expect(writeOutput('reused')).toBe('true');
});

test('records and reuses the Windows package independently', () => {
  rmSync(assets, { recursive: true, force: true });
  mkdirSync(assets);
  rmSync(store, { recursive: true, force: true });
  mkdirSync(store);
  for (const [name, body] of [
    ['Storyflow-x64.exe', 'exe'],
    ['Storyflow-x64.exe.blockmap', 'exe-map'],
    ['latest.yml', 'windows'],
  ]) writeFileSync(join(assets, name), body);
  expect(run(['write', '--platform=win32-x64', '--assets-dir', assets]).exitCode).toBe(0);
  for (const file of ['Storyflow-x64.exe', 'Storyflow-x64.exe.blockmap', 'latest.yml']) {
    writeFileSync(join(store, file), readFileSync(join(assets, file)));
  }
  expect(run(['reuse', '--platform=win32-x64']).exitCode).toBe(0);
  expect(writeOutput('reused')).toBe('true');
});

test('a full draft rerun can reuse one or both platform receipts without package writes', () => {
  expect(run(['write', '--platform=darwin-arm64', '--assets-dir', assets]).exitCode).toBe(0);
  seedPackageStore();
  rmSync(assets, { recursive: true, force: true });
  mkdirSync(assets);
  for (const [name, body] of [['Storyflow-x64.exe', 'exe'], ['Storyflow-x64.exe.blockmap', 'exe-map'], ['latest.yml', 'windows']]) {
    writeFileSync(join(assets, name), body);
  }
  expect(run(['write', '--platform=win32-x64', '--assets-dir', assets]).exitCode).toBe(0);
  for (const file of ['Storyflow-x64.exe', 'Storyflow-x64.exe.blockmap', 'latest.yml']) {
    writeFileSync(join(store, file), readFileSync(join(assets, file)));
  }

  expect(run(['reuse', '--platform=darwin-arm64']).exitCode).toBe(0);
  expect(writeOutput('reused')).toBe('true');
  expect(run(['reuse', '--platform=win32-x64']).exitCode).toBe(0);
  expect(writeOutput('reused')).toBe('true');
  expect(readFileSync(join(temp, 'gh.log'), 'utf8').match(/^UPLOAD /gm)).toHaveLength(2);
});

test('treats changed config, changed bytes, and incomplete receipts as no receipt', () => {
  expect(run(['write', '--platform=darwin-arm64', '--assets-dir', assets]).exitCode).toBe(0);
  seedPackageStore();

  const changedConfig = run(['reuse', '--platform=darwin-arm64'], { CRAFT_CLIENT_AUTH_BROKER_URL: 'broker-b' });
  expect(changedConfig.exitCode).toBe(0);
  expect(writeOutput('reused')).toBe('false');

  writeFileSync(join(store, 'Storyflow-arm64.dmg'), 'changed');
  const changedBytes = run(['reuse', '--platform=darwin-arm64']);
  expect(changedBytes.exitCode).toBe(0);
  expect(writeOutput('reused')).toBe('false');

  rmSync(join(store, 'Storyflow-arm64.zip'), { force: true });
  const missing = run(['reuse', '--platform=darwin-arm64']);
  expect(missing.exitCode).toBe(0);
  expect(writeOutput('reused')).toBe('false');
});

test('does not block a rebuild when the draft or receipt cannot be read', () => {
  expect(run(['reuse', '--platform=darwin-arm64'], { GH_UNAVAILABLE: '1' }).exitCode).toBe(0);
  expect(writeOutput('reused')).toBe('false');
  expect(run(['reuse', '--platform=darwin-arm64'], { GH_PUBLIC: '1' }).exitCode).toBe(0);
  expect(writeOutput('reused')).toBe('false');
  expect(run(['write', '--platform=darwin-arm64', '--assets-dir', assets], { GH_UPLOAD_FAIL: '1' }).exitCode).toBe(0);
});

test('includes non-secret build variables in the platform configuration hash', () => {
  const base = { ...process.env, CRAFT_CLIENT_AUTH_BROKER_URL: 'broker-a' };
  const changed = { ...base, CRAFT_CLIENT_AUTH_BROKER_URL: 'broker-b' };
  expect(buildConfigHash('win32-x64', root, base)).not.toBe(buildConfigHash('win32-x64', root, changed));
});
