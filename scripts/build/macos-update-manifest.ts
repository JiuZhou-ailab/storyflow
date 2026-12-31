// input: electron-builder's latest-mac.yml
// output: Apple Silicon update metadata for electron-updater and install-app.sh
// pos: Validate the ZIP and annotate each file before publishing either manifest

import { readFileSync, writeFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { releaseAssetFiles } from '@craft-agent/shared/release-assets';

interface MacFile {
  url: string;
  sha512: string;
  size: number;
  arch?: string;
}

export function annotateMacManifest(source: string): string {
  const manifest = yaml.load(source) as {
    version: string; files: MacFile[]; path: string; sha512: string; releaseDate: string;
  };
  const { version, path, sha512, releaseDate } = manifest;
  const { macArm64Zip, macArm64Dmg } = releaseAssetFiles;
  const files = manifest.files.map(file => {
    if ((file.url !== macArm64Zip && file.url !== macArm64Dmg) ||
        (file.arch !== undefined && file.arch !== 'arm64') || !file.sha512 || !(file.size > 0)) {
      throw new Error(`Invalid Apple Silicon update file: ${file.url}`);
    }
    return { url: file.url, sha512: file.sha512, arch: 'arm64', size: file.size };
  });
  const zips = files.filter(file => file.url === macArm64Zip);
  if (!version || !releaseDate || path !== macArm64Zip || zips.length !== 1 || zips[0].sha512 !== sha512) {
    throw new Error('Expected one matching Apple Silicon ZIP in latest-mac.yml');
  }
  // The shell installer without yq reads the first matching architecture.
  const ordered = [zips[0], ...files.filter(file => file.url !== macArm64Zip)];
  return yaml.dump({ version, files: ordered, path, sha512, releaseDate }, { lineWidth: -1 });
}

if (import.meta.main) {
  const path = process.argv[2];
  writeFileSync(path, annotateMacManifest(readFileSync(path, 'utf8')));
}
