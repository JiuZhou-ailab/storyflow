// input: A draft release, one platform's package files, and the current source tree
// output: A signed-by-hash receipt that permits safe package reuse on a full draft rerun
// pos: Keep receipt creation and validation in one executable boundary used by release jobs

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

type Platform = 'darwin-arm64' | 'win32-x64';
type Receipt = {
  schemaVersion: 1;
  tag: string;
  commit: string;
  platform: Platform;
  configHash: string;
  files: Record<string, string>;
};

const PLATFORM_FILES: Record<Platform, readonly string[]> = {
  'darwin-arm64': [
    'Storyflow-arm64.dmg',
    'Storyflow-arm64.zip',
    'Storyflow-arm64.dmg.blockmap',
    'Storyflow-arm64.zip.blockmap',
    'latest-mac.yml',
    'latest-mac-arm64.yml',
  ],
  'win32-x64': [
    'Storyflow-x64.exe',
    'Storyflow-x64.exe.blockmap',
    'latest.yml',
  ],
};

const CONFIG_FILES: Record<Platform, readonly string[]> = {
  'darwin-arm64': [
    '.github/workflows/release.yml',
    'apps/electron/electron-builder.yml',
    'scripts/build.ts',
    'scripts/build/common.ts',
    'scripts/build/darwin.ts',
    'scripts/build/package-artifact.ts',
    'scripts/release-receipt.ts',
    'package.json',
    'bun.lock',
  ],
  'win32-x64': [
    '.github/workflows/release.yml',
    'apps/electron/electron-builder.yml',
    'scripts/build.ts',
    'scripts/build/common.ts',
    'scripts/build/win32.ts',
    'scripts/build/package-artifact.ts',
    'scripts/release-receipt.ts',
    'package.json',
    'bun.lock',
  ],
};

const BUILD_VARIABLES: Record<Platform, readonly string[]> = {
  'darwin-arm64': [
    'CRAFT_REQUIRE_MAC_SIGNING',
    'CRAFT_SKIP_INSTALL',
    'CRAFT_CLIENT_AUTH_REQUIRED',
    'CRAFT_CLIENT_AUTH_BROKER_URL',
    'CRAFT_CLIENT_FEISHU_APP_ID',
    'CRAFT_CLIENT_NEON_AUTH_BASE_URL',
    'CRAFT_CLIENT_NEON_AUTH_USERNAME_EMAIL_DOMAIN',
    'CRAFT_CLIENT_NEON_AUTH_SIGN_UP_ENABLED',
  ],
  'win32-x64': [
    'CRAFT_SKIP_INSTALL',
    'CRAFT_CLIENT_AUTH_REQUIRED',
    'CRAFT_CLIENT_AUTH_BROKER_URL',
    'CRAFT_CLIENT_FEISHU_APP_ID',
    'CRAFT_CLIENT_NEON_AUTH_BASE_URL',
    'CRAFT_CLIENT_NEON_AUTH_USERNAME_EMAIL_DOMAIN',
    'CRAFT_CLIENT_NEON_AUTH_SIGN_UP_ENABLED',
  ],
};

function usage(): string {
  return [
    'Usage: bun scripts/release-receipt.ts <write|reuse> --platform=darwin-arm64|win32-x64',
    '',
    'write options: --assets-dir <directory> [--tag <tag>] [--commit <sha>] [--config-hash <hash>]',
    'reuse options: [--tag <tag>] [--commit <sha>] [--config-hash <hash>]',
  ].join('\n');
}

function parsePlatform(value: string | undefined): Platform {
  if (value === 'darwin-arm64' || value === 'win32-x64') return value;
  throw new Error(`Invalid --platform value: ${value || '(missing)'}`);
}

function parseCommand(argv: string[]): { command: 'write' | 'reuse'; platform: Platform; assetsDir: string; tag: string; commit: string; configHash?: string } {
  const command = argv[0];
  if (command !== 'write' && command !== 'reuse') throw new Error(usage());
  const { values } = parseArgs({
    args: argv.slice(1),
    allowPositionals: false,
    options: {
      platform: { type: 'string' },
      'assets-dir': { type: 'string' },
      tag: { type: 'string' },
      commit: { type: 'string' },
      'config-hash': { type: 'string' },
    },
  });
  return {
    command,
    platform: parsePlatform(values.platform),
    assetsDir: values['assets-dir'] ?? '',
    tag: values.tag ?? process.env.RELEASE_TAG ?? '',
    commit: values.commit ?? process.env.GITHUB_SHA ?? '',
    configHash: values['config-hash'],
  };
}

function requireReleaseIdentity(tag: string, commit: string): void {
  if (!/^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(tag)) throw new Error(`Invalid release tag: ${tag || '(missing)'}`);
  if (!commit.trim()) throw new Error('Missing release commit');
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function buildConfigHash(
  platform: Platform,
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const hash = createHash('sha256');
  for (const file of CONFIG_FILES[platform]) {
    const path = join(cwd, file);
    hash.update(file);
    hash.update('\0');
    hash.update(readFileSync(path));
    hash.update('\0');
  }
  for (const name of BUILD_VARIABLES[platform]) {
    hash.update(`env:${name}\0${env[name] ?? ''}\0`);
  }
  return hash.digest('hex');
}

function configHash(platform: Platform, supplied: string | undefined): string {
  return supplied?.trim() || buildConfigHash(platform);
}

function writeOutput(name: string, value: string): void {
  const path = process.env.GITHUB_OUTPUT;
  if (path) appendFileSync(path, `${name}=${value}\n`);
}

function runGh(args: string[]): string {
  const result = Bun.spawnSync(['gh', ...args], {
    env: process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stdout = new TextDecoder().decode(result.stdout).trim();
  if (result.exitCode !== 0) throw new Error(`gh ${args.join(' ')} failed`);
  return stdout;
}

function receiptName(platform: Platform): string {
  return `storyflow-release-receipt-${platform}.json`;
}

function makeReceipt(options: ReturnType<typeof parseCommand>, files: Record<string, string>): Receipt {
  requireReleaseIdentity(options.tag, options.commit);
  return {
    schemaVersion: 1,
    tag: options.tag,
    commit: options.commit,
    platform: options.platform,
    configHash: configHash(options.platform, options.configHash),
    files,
  };
}

function expectedFiles(platform: Platform): readonly string[] {
  return PLATFORM_FILES[platform];
}

function loadReceipt(path: string): Receipt {
  const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<Receipt>;
  if (value.schemaVersion !== 1 || typeof value.tag !== 'string' || typeof value.commit !== 'string' ||
      (value.platform !== 'darwin-arm64' && value.platform !== 'win32-x64') || typeof value.configHash !== 'string' ||
      !value.files || typeof value.files !== 'object' || Array.isArray(value.files)) {
    throw new Error('malformed receipt');
  }
  for (const [file, digest] of Object.entries(value.files)) {
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`invalid digest for ${file}`);
  }
  return value as Receipt;
}

function validateReceipt(receipt: Receipt, options: ReturnType<typeof parseCommand>, directory: string): void {
  const files = expectedFiles(options.platform);
  if (receipt.tag !== options.tag || receipt.commit !== options.commit || receipt.platform !== options.platform ||
      receipt.configHash !== configHash(options.platform, options.configHash)) throw new Error('receipt identity mismatch');
  const names = Object.keys(receipt.files).sort();
  if (names.length !== files.length || names.some((name, index) => name !== [...files].sort()[index])) {
    throw new Error('receipt file list mismatch');
  }
  for (const file of files) {
    const path = join(directory, file);
    if (!existsSync(path) || sha256(path) !== receipt.files[file]) throw new Error(`asset hash mismatch for ${file}`);
  }
}

async function writeReceipt(options: ReturnType<typeof parseCommand>): Promise<void> {
  if (!options.assetsDir) throw new Error('Missing --assets-dir for write');
  const files: Record<string, string> = {};
  for (const file of expectedFiles(options.platform)) {
    const path = join(options.assetsDir, file);
    if (!existsSync(path)) throw new Error(`Missing package asset: ${file}`);
    files[file] = sha256(path);
  }
  const receipt = makeReceipt(options, files);
  const directory = mkdtempSync(join(tmpdir(), 'storyflow-release-receipt-'));
  try {
    const path = join(directory, receiptName(options.platform));
    writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`);
    runGh(['release', 'upload', options.tag, path, '--clobber']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function noReceipt(reason: string): void {
  writeOutput('reused', 'false');
  console.log(`No reusable package receipt: ${reason}`);
}

async function reuseReceipt(options: ReturnType<typeof parseCommand>): Promise<void> {
  requireReleaseIdentity(options.tag, options.commit);
  if (process.env.RELEASE_PROFILE && process.env.RELEASE_PROFILE !== 'full') {
    noReceipt('artifact profile is not full');
    return;
  }
  let draft: string;
  try {
    draft = runGh(['release', 'view', options.tag, '--json', 'isDraft', '--jq', '.isDraft']);
  } catch {
    noReceipt('release is unavailable');
    return;
  }
  if (draft !== 'true') {
    noReceipt('release is not a draft');
    return;
  }

  const directory = mkdtempSync(join(tmpdir(), 'storyflow-release-receipt-'));
  try {
    const name = receiptName(options.platform);
    try {
      runGh(['release', 'download', options.tag, '--dir', directory, '--pattern', name]);
    } catch {
      noReceipt('receipt is missing or unavailable');
      return;
    }
    let receipt: Receipt;
    try {
      receipt = loadReceipt(join(directory, name));
    } catch (error) {
      noReceipt(error instanceof Error ? error.message : 'malformed receipt');
      return;
    }
    try {
      runGh(['release', 'download', options.tag, '--dir', directory, ...expectedFiles(options.platform).flatMap(file => ['--pattern', file])]);
      validateReceipt(receipt, options, directory);
    } catch (error) {
      noReceipt(error instanceof Error ? error.message : 'package files are unavailable');
      return;
    }
    writeOutput('reused', 'true');
    console.log(`Reusing verified ${options.platform} package from draft ${options.tag}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const options = parseCommand(Bun.argv.slice(2));
  if (options.command === 'write') {
    try {
      await writeReceipt(options);
    } catch (error) {
      console.warn(`::warning::Release receipt was not written: ${error instanceof Error ? error.message : error}`);
    }
    return;
  }
  await reuseReceipt(options);
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
