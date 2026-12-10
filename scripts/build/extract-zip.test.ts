// input: Zip archive extraction helper in scripts/build/common.ts
// output: Regression coverage guaranteeing Windows hosts extract zips without relying on Unix unzip
// pos: Prevents Windows installer builds from failing on runner images without unzip on PATH

import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractZip } from './common.ts';

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Builds a minimal valid single-file uncompressed (STORE) ZIP buffer without external tools. */
function makeSingleFileZip(entryName: string, content: string): Uint8Array {
  const nameBytes = new TextEncoder().encode(entryName);
  const dataBytes = new TextEncoder().encode(content);
  const checksum = crc32(dataBytes);

  const localHeader = new ArrayBuffer(30 + nameBytes.length);
  const lv = new DataView(localHeader);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(4, 20, true);
  lv.setUint16(8, 0, true); // STORE
  lv.setUint32(14, checksum, true);
  lv.setUint32(18, dataBytes.length, true);
  lv.setUint32(22, dataBytes.length, true);
  lv.setUint16(26, nameBytes.length, true);
  new Uint8Array(localHeader, 30).set(nameBytes);

  const centralOffset = localHeader.byteLength + dataBytes.length;
  const centralHeader = new ArrayBuffer(46 + nameBytes.length);
  const cv = new DataView(centralHeader);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(4, 20, true);
  cv.setUint16(6, 20, true);
  cv.setUint16(10, 0, true); // STORE
  cv.setUint32(16, checksum, true);
  cv.setUint32(20, dataBytes.length, true);
  cv.setUint32(24, dataBytes.length, true);
  cv.setUint16(28, nameBytes.length, true);
  cv.setUint32(42, 0, true);
  new Uint8Array(centralHeader, 46).set(nameBytes);

  const eocd = new ArrayBuffer(22);
  const ev = new DataView(eocd);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, centralHeader.byteLength, true);
  ev.setUint32(16, centralOffset, true);

  const out = new Uint8Array(centralOffset + centralHeader.byteLength + eocd.byteLength);
  out.set(new Uint8Array(localHeader), 0);
  out.set(dataBytes, localHeader.byteLength);
  out.set(new Uint8Array(centralHeader), centralOffset);
  out.set(new Uint8Array(eocd), centralOffset + centralHeader.byteLength);
  return out;
}

describe('extractZip cross-platform extraction', () => {
  it('uses PowerShell Expand-Archive with env-bound paths on win32 hosts', async () => {
    const calls: Array<{ cmd: string[]; env?: Record<string, string | undefined> }> = [];
    const fakeSpawn = ((cmd: string[], opts?: { env?: Record<string, string | undefined> }) => {
      calls.push({ cmd, env: opts?.env });
      return {
        exited: Promise.resolve(0),
        stdout: new ReadableStream(),
        stderr: new ReadableStream(),
      };
    }) as unknown as typeof Bun.spawn;

    await extractZip('C:\\temp\\bun-windows-x64.zip', 'C:\\temp\\out dir', {
      hostPlatform: 'win32',
      which: (name) => (name === 'pwsh' ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : null),
      spawn: fakeSpawn,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toEqual([
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Expand-Archive -LiteralPath $env:CRAFT_ZIP_PATH -DestinationPath $env:CRAFT_ZIP_DEST -Force',
    ]);
    expect(calls[0]?.env?.CRAFT_ZIP_PATH).toBe('C:\\temp\\bun-windows-x64.zip');
    expect(calls[0]?.env?.CRAFT_ZIP_DEST).toBe('C:\\temp\\out dir');
  });

  it('surfaces PowerShell Expand-Archive errors on win32 hosts', async () => {
    const fakeSpawn = (() => ({
      exited: Promise.resolve(1),
      stdout: new ReadableStream(),
      stderr: new Response('archive corrupted').body,
    })) as unknown as typeof Bun.spawn;

    await expect(
      extractZip('C:\\temp\\bad.zip', 'C:\\temp\\out', {
        hostPlatform: 'win32',
        which: () => null,
        spawn: fakeSpawn,
      }),
    ).rejects.toThrow('Expand-Archive failed (exit 1): archive corrupted');
  });

  it('extracts a real zip archive on the current host', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'storyflow-extract-zip-'));
    try {
      const destDir = join(workDir, 'dest');
      const zipPath = join(workDir, 'sample.zip');
      mkdirSync(destDir, { recursive: true });
      writeFileSync(zipPath, makeSingleFileZip('nested/hello.txt', 'storyflow-zip-ok'));

      await extractZip(zipPath, destDir);
      expect(readFileSync(join(destDir, 'nested', 'hello.txt'), 'utf8')).toBe('storyflow-zip-ok');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
