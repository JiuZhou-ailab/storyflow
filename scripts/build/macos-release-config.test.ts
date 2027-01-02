// input: Release workflows, marketing deployment workflow, and Electron builder configuration
// output: Regression coverage for desktop releases and the public landing deployment boundary
// pos: Release safety guard for signed artifacts, updates, and independent landing delivery

import { describe, expect, test } from 'bun:test';
import { annotateMacManifest } from './macos-update-manifest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';

const rootDir = join(import.meta.dir, '..', '..');

function readRepoFile(path: string): string {
  return readFileSync(join(rootDir, path), 'utf8');
}

describe('macOS release configuration', () => {
  test('requires Developer ID signing and notarization for official macOS release artifacts', () => {
    const builderConfig = readRepoFile('apps/electron/electron-builder.yml');

    expect(builderConfig).toContain('forceCodeSigning: true');
    expect(builderConfig).toContain('notarize: true');
    expect(builderConfig).toContain('sign: true');
    expect(builderConfig).toContain('CFBundleIconName: icon');
    expect((yaml.load(builderConfig) as { mac: { target: unknown } }).mac.target).toEqual([
      { target: 'dmg', arch: ['arm64'] },
      { target: 'zip', arch: ['arm64'] },
    ]);
  });

  test('fails closed before draft creation when official release credentials are unavailable', () => {
    const workflow = readRepoFile('.github/workflows/release.yml');

    expect(workflow).toContain('preflight-release-secrets:');
    expect(workflow).toContain('Verify release secrets');
    expect(workflow).toContain('Missing CSC_LINK');
    expect(workflow).toContain('Missing Apple notarization credentials');
    expect(workflow).toContain(
      'for name in STORYFLOW_R2_BUCKET CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID',
    );
    expect(workflow).toContain('missing+=("Missing $name")');
    expect(workflow).toMatch(/create-release:\n\s+needs: preflight-release-secrets/);
    expect(workflow).toContain('gh release create "$RELEASE_TAG" --draft');
    expect(workflow).toContain('gh release edit "$RELEASE_TAG" --draft=false');
    expect(workflow).toContain('CRAFT_REQUIRE_MAC_SIGNING: "1"');
    expect(workflow).toContain('timeout-minutes: 360');
    expect(workflow).toContain('CSC_LINK: ${{ secrets.CSC_LINK }}');
    expect(workflow).toContain('CSC_KEY_PASSWORD: ${{ secrets.CSC_KEY_PASSWORD }}');
    expect(workflow).toContain('APPLE_TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}');
    expect(workflow).toContain('APPLE_ID: ${{ secrets.APPLE_ID }}');
    expect(workflow).toContain('APPLE_APP_SPECIFIC_PASSWORD: ${{ secrets.APPLE_APP_SPECIFIC_PASSWORD }}');
    expect(workflow).toContain('APPLE_API_KEY_BASE64: ${{ secrets.APPLE_API_KEY_BASE64 }}');
    expect(workflow).toContain('if [ -n "$APPLE_API_KEY_BASE64" ] && [ -n "$APPLE_API_KEY_ID" ]; then');
    expect(workflow).toContain('APPLE_API_ISSUER is optional and should be omitted for Individual API keys');
    expect(workflow).toContain('CRAFT_MACOS_NOTARIZE_ATTEMPTS: "3"');
    expect(workflow).toContain('CRAFT_MACOS_NOTARIZE_RETRY_DELAY_SECONDS: "60"');
    expect(workflow).toContain('CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}');
    expect(workflow).toContain('CLOUDFLARE_ACCOUNT_ID: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}');
    expect(workflow).not.toContain('STORYFLOW_R2_ACCESS_KEY_ID');
    expect(workflow).toContain('Publish release assets to Cloudflare R2');
    expect(workflow).toContain('bun run release:upload-r2');
    expect(workflow).toContain('Verify public release surfaces');
    expect(workflow.indexOf('Publish GitHub Release')).toBeGreaterThan(
      workflow.indexOf('Verify release assets'),
    );
    expect(workflow.indexOf('Publish GitHub Release')).toBeLessThan(
      workflow.indexOf('Publish release assets to Cloudflare R2'),
    );
    expect(workflow.indexOf('Verify public release surfaces')).toBeGreaterThan(
      workflow.indexOf('Publish release assets to Cloudflare R2'),
    );
    expect(workflow).toContain('Annotate macOS update manifest');
    expect(workflow).toContain('bun scripts/build/macos-update-manifest.ts "$manifest"');
    expect(workflow).toContain('cp "$manifest" "apps/electron/release/latest-mac-arm64.yml"');
    for (const file of ['Storyflow-arm64.dmg', 'Storyflow-arm64.zip', 'latest-mac.yml', 'latest-mac-arm64.yml']) {
      expect(workflow).toContain(`            apps/electron/release/${file}\n`);
    }
    expect(workflow).toContain('gh release upload "$RELEASE_TAG" "${files[@]}" --clobber');
    expect(workflow).not.toContain('Merge macOS update manifests');
    expect(workflow).not.toContain('awk');
    expect(workflow.replaceAll('Storyflow-x64.exe', '')).not.toContain('Storyflow-x64');
    expect(workflow).not.toMatch(/latest-mac-x64|build-x64|--platform=darwin --arch=x64/);
    for (const asset of ['Storyflow-arm64.dmg', 'Storyflow-arm64.zip', 'latest-mac.yml', 'latest-mac-arm64.yml', 'latest.yml']) {
      expect(workflow).toContain(`grep -E '^${asset.replace('.', '\\.')}$'`);
    }
    expect(workflow.match(/verify_head Storyflow-arm64\.dmg/g)).toHaveLength(2);
    expect(workflow.match(/verify_head Storyflow-x64\.exe/g)).toHaveLength(2);
    expect(existsSync(join(rootDir, 'scripts/upload-r2-release-assets.ts'))).toBe(true);
  });

  test('deploys marketing independently from desktop releases', () => {
    const releaseWorkflow = readRepoFile('.github/workflows/release.yml');
    const marketingWorkflow = readRepoFile('.github/workflows/deploy-marketing.yml');

    expect(marketingWorkflow).toMatch(/push:\n\s+branches:\n\s+- main/);
    expect(marketingWorkflow).toContain('workflow_dispatch:');
    expect(marketingWorkflow).toContain('workflow_call:');
    expect(marketingWorkflow).toContain('- "apps/marketing/**"');
    expect(marketingWorkflow).toContain('- "apps/electron/resources/release-notes/*.md"');
    expect(marketingWorkflow).toContain('- "scripts/build-marketing.ts"');
    expect(marketingWorkflow).toContain('group: deploy-marketing-production');
    expect(marketingWorkflow).toContain('cancel-in-progress: false');
    expect(marketingWorkflow).toMatch(/uses: actions\/checkout@v5\n\s+with:\n\s+ref: main/);
    expect(marketingWorkflow).toContain('bun test apps/marketing/src/__tests__/downloads.test.ts');
    expect(marketingWorkflow).toContain('bun run marketing:build');
    expect(marketingWorkflow).toContain('bunx wrangler pages deploy apps/marketing/dist');
    expect(marketingWorkflow).toContain(
      "STORYFLOW_PAGES_PROJECT_NAME: ${{ vars.STORYFLOW_PAGES_PROJECT_NAME || 'storyflow' }}",
    );
    expect(releaseWorkflow).not.toContain('deploy-marketing:');
    expect(releaseWorkflow).not.toContain('uses: ./.github/workflows/deploy-marketing.yml');
    expect(releaseWorkflow).not.toContain('bunx wrangler pages deploy apps/marketing/dist');
  });

  test('official release workflow validates versions and never builds Windows with dev runtime', () => {
    const workflow = readRepoFile('.github/workflows/release.yml');
    const validateWorkflow = readRepoFile('.github/workflows/validate.yml');
    const windowsBuild = readRepoFile('scripts/build/win32.ts');
    const packageManifest = JSON.parse(readRepoFile('package.json')) as {
      scripts: Record<string, string>;
    };

    expect(workflow).toContain('bun run check-version');
    expect(workflow).toContain("RELEASE_VERSION: ${{ github.event_name == 'workflow_dispatch' && inputs.version || github.ref_name }}");
    expect(packageManifest.scripts['validate:ci']).toMatch(/^bun run validate:dev && bun run lint && bun run test &&/);
    expect(workflow).toMatch(/full\|""\)\n\s+bun run validate:ci\n\s+;;/);
    expect(validateWorkflow).toContain('run: bun run validate:ci');
    expect(workflow).toContain('run: bun run electron:dist:win');
    expect(workflow).not.toContain('run: bun run electron:dist:dev:win');
    expect(windowsBuild).toContain("run('bun run electron:build:assets', rootDir)");
    expect(windowsBuild).toContain("run('bun run electron:build:validate', rootDir)");
  });

  test('publishes the curated version note across release surfaces', () => {
    const workflow = readRepoFile('.github/workflows/release.yml');

    expect(workflow).toContain('--curated-notes="apps/electron/resources/release-notes/$version.md"');
    expect(workflow).toContain('--notes-file "$notes_file"');
    expect(workflow).not.toContain('--generate-notes');
    expect(workflow).not.toContain('STORYFLOW_WHATS_NEW_OPENAI_API_KEY');
  });

  test('cross-builds only the Apple Silicon package on Intel and runs packaged E2E on Apple Silicon', () => {
    const { jobs } = yaml.load(readRepoFile('.github/workflows/release.yml')) as { jobs: Record<string, {
      'runs-on': string;
      steps?: { name: string; if?: string; run?: string }[];
    }> };
    const checks = ['Run packaged core E2E', 'Verify packaged Pi Extension loader'];
    const build = jobs['build-arm64'];
    // The Intel machine is only the build host; removing it would stop Apple Silicon releases.
    expect(build['runs-on']).toBe('macos-15-intel');
    expect(Object.keys(jobs).filter(name => jobs[name]['runs-on'] === 'macos-15-intel')).toEqual(['build-arm64']);
    const commands = build.steps!.map(step => step.run ?? '').join('\n');
    expect(commands).toContain('electron:dist:mac -- --arch=arm64');
    expect(commands).toContain('electron:package:verify -- --platform=darwin --arch=arm64');
    for (const check of ['codesign --verify', 'spctl --assess', 'stapler validate']) expect(commands).toContain(check);
    // Package work is skipped only after a matching draft receipt has been verified.
    const reuse = build.steps!.find(step => step.name === 'Check for reusable macOS package receipt')!;
    expect(reuse.if).toBe("${{ github.event_name != 'workflow_dispatch' || inputs.release_profile == 'full' }}");
    const packageSteps = [
      'Install uv', 'Install dependencies', "Generate What's New", 'Build macOS artifacts',
      'Verify macOS signing and notarization', 'Annotate macOS update manifest',
      'Verify macOS package content and size budgets',
    ];
    for (const name of packageSteps) {
      expect(build.steps!.find(step => step.name === name)?.if).toBe("steps.reuse.outputs.reused != 'true'");
    }
    expect(build.steps!.find(step => step.name === 'Save macOS package evidence')?.if)
      .toBe("${{ always() && steps.reuse.outputs.reused != 'true' }}");
    const writer = build.steps!.find(step => step.name === 'Write macOS package receipt')!;
    expect(writer.if).toContain('success()');
    expect(writer.if).toContain("inputs.release_profile == 'full'");
    expect(writer.if).toContain("steps.reuse.outputs.reused != 'true'");
    expect((writer as { 'continue-on-error'?: boolean })['continue-on-error']).toBe(true);
    const conditionalNames = build.steps!.filter(step => step.if).map(step => step.name);
    expect(conditionalNames).toEqual([
      'Check for reusable macOS package receipt', ...packageSteps,
      'Save macOS package evidence', 'Write macOS package receipt',
    ]);
    for (const check of checks) expect(build.steps!.map(step => step.name)).not.toContain(check);
    for (const name of ['verify-arm64-1', 'verify-arm64-2', 'verify-arm64-3']) {
      expect(jobs[name]['runs-on']).toBe('macos-latest');
      expect(jobs[name].steps!.slice(-2).map(step => [step.name, step.if])).toEqual(checks.map(check => [check, undefined]));
    }
  });

  test('manual release profiles can publish platform hotfixes and prune old R2 releases', () => {
    const workflow = readRepoFile('.github/workflows/release.yml');

    expect(workflow).toContain('release_profile:');
    expect(workflow).toContain('- windows-hotfix');
    expect(workflow).toContain('- macos-hotfix');
    expect(workflow).toContain("RELEASE_PROFILE: ${{ github.event_name == 'workflow_dispatch' && inputs.release_profile || 'full' }}");
    expect(workflow).toContain("inputs.release_profile == 'full' || inputs.release_profile == 'macos-hotfix'");
    expect(workflow).toContain("inputs.release_profile == 'full' || inputs.release_profile == 'windows-hotfix'");
    expect(workflow).toContain('UPLOAD_PROFILE="windows"');
    expect(workflow).toContain('UPLOAD_PROFILE="macos"');
    expect(workflow).toContain('--profile="$UPLOAD_PROFILE"');
    expect(workflow).toContain('--retain-releases="${STORYFLOW_R2_RETAIN_RELEASES:-5}"');
    expect(workflow).toContain('A platform hotfix requires an existing release');
  });

  test('desktop release builds skip duplicate dependency installs', () => {
    const commonBuild = readRepoFile('scripts/build/common.ts');
    const workflow = readRepoFile('.github/workflows/release.yml');

    expect(commonBuild).toContain('CRAFT_SKIP_INSTALL');
    expect(commonBuild).toContain('bun install --frozen-lockfile');
    expect(workflow.match(/CRAFT_SKIP_INSTALL: "1"/g)).toHaveLength(2);
    expect(workflow).toContain('bun install --frozen-lockfile --linker=hoisted');
  });

  test('local unsigned macOS builds disable app and DMG signing explicitly', () => {
    const darwinBuild = readRepoFile('scripts/build/darwin.ts');

    expect(darwinBuild).toContain('-c.mac.forceCodeSigning=false');
    expect(darwinBuild).toContain('-c.mac.notarize=false');
    expect(darwinBuild).toContain('-c.mac.identity=null');
    expect(darwinBuild).toContain('-c.dmg.sign=false');
  });

  test('normalizes PKCS#12 certificates into a macOS security-compatible format', () => {
    const darwinBuild = readRepoFile('scripts/build/darwin.ts');

    expect(darwinBuild).toContain("['pkcs12', '-export', '-legacy'");
  });

  test('publishes updater manifests from the public R2 endpoint', () => {
    const builderConfig = readRepoFile('apps/electron/electron-builder.yml');
    const autoUpdate = readRepoFile('apps/electron/src/main/auto-update.ts');
    const installScript = readRepoFile('scripts/install-app.sh');
    const windowsInstallScript = readRepoFile('scripts/install-app.ps1');

    expect(builderConfig).toContain('provider: generic');
    expect(builderConfig).toContain('url: https://story-storage.zjding.com/latest');
    expect(autoUpdate).toContain('public R2 download');
    expect(installScript).toContain(
      'RELEASE_DOWNLOAD_URL="${STORYFLOW_DOWNLOAD_BASE_URL:-https://story-storage.zjding.com/latest}"',
    );
    expect(windowsInstallScript).toContain('https://story-storage.zjding.com/latest');
    expect(builderConfig).not.toContain('craft-agents-oss/releases/latest/download');
    expect(installScript).not.toContain('craft-agents-oss/releases/latest/download');
  });

  test('fails the official macOS release build before upload if Gatekeeper verification fails', () => {
    const darwinBuild = readRepoFile('scripts/build/darwin.ts');
    const workflow = readRepoFile('.github/workflows/release.yml');

    expect(darwinBuild).toContain('validateMacReleaseCredentials');
    expect(darwinBuild).toContain('notarizeDmg');
    expect(darwinBuild).toContain('verifyMacReleaseArtifacts');
    expect(darwinBuild).toContain('runElectronBuilderWithRetries');
    expect(darwinBuild).toContain('retrying after');
    expect(darwinBuild).toContain('npx electron-builder');
    expect(darwinBuild).toContain('-c.mac.forceCodeSigning=true');
    expect(darwinBuild).toContain('-c.mac.notarize=true');
    expect(darwinBuild).toContain('selectNotarizationCredentials');
    expect(darwinBuild).toContain('APPLE_API_ISSUER');
    expect(darwinBuild).toContain('delete process.env.APPLE_ID');
    expect(darwinBuild).toContain('codesign --verify --deep --strict');
    expect(darwinBuild).toContain('spctl --assess');
    expect(darwinBuild).toContain('notarytool submit');
    expect(darwinBuild).toContain('xcrun stapler staple');
    expect(darwinBuild).toContain('spctl --assess --type open --context context:primary-signature');
    expect(darwinBuild).toContain('xcrun stapler validate');
    expect(darwinBuild).toContain('DMG artifact present');
    expect(darwinBuild).toContain('ZIP artifact present');
    expect(darwinBuild).toContain('Storyflow.app');
    expect(workflow).toContain('Verify macOS signing and notarization');
  });

  test('installer verifies macOS trust and uses zip artifacts for app replacement', () => {
    const installScript = readRepoFile('scripts/install-app.sh');

    expect(installScript).not.toContain('Open Anyway');
    expect(installScript).not.toContain('temporary workaround for unsigned or non-notarized builds');
    expect(installScript).toContain('verify_macos_app_trust');
    expect(installScript).toContain('staged_app="$install_temp_dir/$APP_NAME"');
    expect(installScript).toContain('backup_app="$backup_temp_dir/$APP_NAME"');
    expect(installScript).toContain('mv "$INSTALL_DIR/$APP_NAME" "$backup_app"');
    expect(installScript).toContain('mv "$staged_app" "$INSTALL_DIR/$APP_NAME"');
    expect(installScript).toContain('mv "$backup_app" "$INSTALL_DIR/$APP_NAME"');
    expect(installScript).toContain('test(\\"[.]zip$\\")');
    expect(installScript).toContain('Expected exactly one .zip artifact for architecture');
    expect(installScript.indexOf('verify_macos_app_trust "$app_source"')).toBeLessThan(
      installScript.indexOf('Removing previous installation'),
    );
    expect(installScript.indexOf('staged_app="$install_temp_dir/$APP_NAME"')).toBeLessThan(
      installScript.indexOf('Removing previous installation'),
    );
  });

  test('macOS build keeps explicit environment values ahead of local dotenv values', () => {
    const commonBuild = readRepoFile('scripts/build/common.ts');
    const envLoader = readRepoFile('scripts/env-loader.ts');

    expect(commonBuild).toContain("loadEnvFiles({ rootDir: config.rootDir, mode: 'build' })");
    expect(envLoader).toContain("['.env.local', '.env']");
    expect(envLoader).toContain("['.env.local', '.env.dev', '.env']");
    expect(envLoader).toContain('if (env[key] === undefined)');
    expect(envLoader).toContain('resolveEnvValue');
    expect(envLoader).toContain('cat\\s+');
  });

  test('macOS manifest helper annotates every file without replacing its checksum', () => {
    const input = [
      'version: 0.26.11',
      'files:',
      '  - url: Storyflow-arm64.zip',
      '    sha512: zip-sha512',
      '    size: 1234',
      '  - url: Storyflow-arm64.dmg',
      '    sha512: dmg-sha512',
      '    size: 5678',
      'path: Storyflow-arm64.zip',
      'sha512: zip-sha512',
      "releaseDate: '2026-12-07T21:04:34.778Z'",
      '',
    ].join('\n');

    expect(yaml.load(annotateMacManifest(input))).toEqual({
      version: '0.26.11',
      files: [
        { url: 'Storyflow-arm64.zip', sha512: 'zip-sha512', arch: 'arm64', size: 1234 },
        { url: 'Storyflow-arm64.dmg', sha512: 'dmg-sha512', arch: 'arm64', size: 5678 },
      ],
      path: 'Storyflow-arm64.zip',
      sha512: 'zip-sha512',
      releaseDate: '2026-12-07T21:04:34.778Z',
    });
    expect(() => annotateMacManifest(input.replace('arm64.dmg', 'x64.dmg'))).toThrow('Invalid Apple Silicon');
    expect(() => annotateMacManifest(input.replace('zip-sha512', 'wrong'))).toThrow('matching Apple Silicon ZIP');
    expect(() => annotateMacManifest(input.replace('arm64.dmg', 'arm64.zip'))).toThrow('matching Apple Silicon ZIP');
  });

  test('cleans stray file metadata in the published v0.26.11 Apple Silicon manifest', () => {
    const source = readRepoFile('scripts/build/fixtures/macos-update/v0.26.11/latest-mac-arm64.yml');
    const { sha512 } = yaml.load(source) as { sha512: string };
    const result = annotateMacManifest(source);
    expect(yaml.load(result)).toEqual({
      version: '0.26.11',
      files: [{ url: 'Storyflow-arm64.zip', sha512, arch: 'arm64', size: 193589778 }],
      path: 'Storyflow-arm64.zip',
      sha512,
      releaseDate: '2026-12-07T21:04:34.778Z',
    });
    expect(annotateMacManifest(result)).toBe(result);
    expect(() => annotateMacManifest(source.replace('arch: arm64', 'arch: x64'))).toThrow('Invalid Apple Silicon');
  });
});
