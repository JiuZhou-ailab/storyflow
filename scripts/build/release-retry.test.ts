// input: Release job graph and simulated Actions job results
// output: Regression checks for package gating, the arm64 launch check and release recovery
// pos: Exercise the actual workflow scripts without triggering a release

import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';

type Job = {
  needs: string | string[];
  if: string;
  'runs-on': string;
  'timeout-minutes': number;
  steps: {
    name: string; env: Record<string, string>; run: string; id?: string; with?: Record<string, unknown>;
    'timeout-minutes'?: number;
  }[];
  outputs: { build: string };
  permissions: object;
};
const { jobs } = yaml.load(readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8')) as {
  jobs: Record<string, Job>;
};
// Each simulated run spawns the real step scripts; a loaded machine exceeds the 5s default.
setDefaultTimeout(30_000);
const tmp = mkdtempSync(join(tmpdir(), 'release-retry-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const root = join(import.meta.dir, '../..');
const workflowWorkspace = root;
const simulationRoot = join(tmp, 'simulation');
const simulationWorkspace = join(simulationRoot, 'workspace');
const simulationStore = join(simulationRoot, 'release-store');
mkdirSync(simulationRoot, { recursive: true });
mkdirSync(join(simulationWorkspace, 'scripts'), { recursive: true });
mkdirSync(join(simulationWorkspace, '.github', 'workflows'), { recursive: true });
mkdirSync(join(simulationWorkspace, 'apps', 'electron'), { recursive: true });
mkdirSync(join(simulationWorkspace, 'scripts', 'build'), { recursive: true });
for (const file of [
  'scripts/release-receipt.ts', 'scripts/require-draft-release.sh',
  '.github/workflows/release.yml', 'apps/electron/electron-builder.yml',
  'scripts/build.ts', 'scripts/build/common.ts', 'scripts/build/darwin.ts',
  'scripts/build/win32.ts', 'scripts/build/package-artifact.ts', 'package.json', 'bun.lock',
]) {
  const target = join(simulationWorkspace, file);
  mkdirSync(join(target, '..'), { recursive: true });
  symlinkSync(join(root, file), target);
}
mkdirSync(join(simulationWorkspace, 'apps/electron/release'));
const receiptStore = join(tmp, 'release-store');
mkdirSync(receiptStore);
mkdirSync(simulationStore);
const gate = jobs['check-packages'];
const stamp = '123/2/abc';
const success = { result: 'success', outputs: { build: stamp } };
const skipped = { result: 'skipped' };
const cancelled = { result: 'cancelled' };
// Queue attempts for the Apple silicon launch check.
const LAUNCHES = ['verify-arm64-1', 'verify-arm64-2', 'verify-arm64-3'];

function run(script: string, env: Record<string, string>, cwd = tmp, workspace = workflowWorkspace) {
  return spawnSync('bash', ['-ec', script], {
    encoding: 'utf8',
    cwd,
    env: {
      PATH: tmp + ':' + process.env.PATH,
      RUNNER_TEMP: tmp, GITHUB_WORKSPACE: workspace,
      GITHUB_OUTPUT: join(tmp, 'output'), RELEASE_TAG: 'v1', RELEASE_PROFILE: 'full',
      GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', GITHUB_SHA: 'abc',
      RECEIPT_STORE: receiptStore,
      GH_LOG: join(tmp, 'gh.log'),
      ...env,
    },
  });
}

// Last value a step script wrote to GITHUB_OUTPUT.
function output(name: string) {
  return readFileSync(join(tmp, 'output'), 'utf8').trim().split('\n').filter(line => line.startsWith(name + '=')).pop()?.slice(name.length + 1);
}

function simulationRun(script: string, env: Record<string, string>) {
  return run(script, {
    ...env,
    PATH: simulationRoot + ':' + process.env.PATH,
    GITHUB_OUTPUT: join(simulationRoot, 'output'),
    RECEIPT_STORE: simulationStore,
    GH_LOG: join(simulationRoot, 'gh.log'),
  }, simulationWorkspace, simulationWorkspace);
}

function simulationOutput(name: string) {
  const path = join(simulationRoot, 'output');
  if (!existsSync(path)) return undefined;
  return readFileSync(path, 'utf8').trim().split('\n').filter(line => line.startsWith(name + '=')).pop()?.slice(name.length + 1);
}

function packages(overrides = {}, profile = 'full') {
  const builds = Object.fromEntries((gate.needs as string[]).map(name => [name, success]));
  return run(gate.steps[0].run, { BUILDS: JSON.stringify({ ...builds, ...overrides }), PROFILE: profile });
}

test('every platform is built once and must upload in the current attempt', () => {
  expect(gate.needs).toEqual(['build-arm64', 'build-windows']);
  expect(Object.keys(jobs).filter(name => name.startsWith('build-'))).toEqual(gate.needs as string[]);
  // An empty `env:` parses as null and makes the whole workflow invalid.
  for (const job of Object.values(jobs)) {
    expect((job as { env?: unknown }).env).not.toBe(null);
    for (const step of job.steps ?? []) expect(step.env).not.toBe(null);
  }
  expect(gate.permissions).toEqual({});
  expect(gate.outputs).toEqual({ attempt: '${{ github.run_attempt }}' });
  expect(jobs['verify-release'].needs).toContain('check-packages');
  expect(jobs['verify-release'].if).toContain("needs.check-packages.result == 'success'");
  expect(jobs['verify-release'].steps[0].env.PACKAGE_ATTEMPT).toBe('${{ needs.check-packages.outputs.attempt }}');
  expect(packages().status).toBe(0);
  for (const name of gate.needs as string[]) {
    expect(jobs[name].outputs.build).toBe('${{ steps.upload.outputs.build }}');
    expect(jobs[name].steps.find(step => step.id === 'upload')?.run)
      .toMatch(/gh release upload.*\n\s*echo "build=\$GITHUB_RUN_ID\/\$GITHUB_RUN_ATTEMPT\/\$GITHUB_SHA"/);
    for (const build of ['122/2/abc', '123/1/abc', '123/2/old']) {
      expect(packages({ [name]: { result: 'success', outputs: { build } } }).status).toBe(1);
    }
    for (const result of ['failure', 'cancelled', 'skipped']) expect(packages({ [name]: { result } }).status).toBe(1);
  }
});

test('hotfixes only require their own platform', () => {
  expect(packages({ 'build-windows': skipped }, 'macos-hotfix').status).toBe(0);
  expect(packages({ 'build-arm64': skipped }, 'windows-hotfix').status).toBe(0);
  expect(packages({ 'build-arm64': skipped }, 'macos-hotfix').status).toBe(1);
  expect(packages({ 'build-windows': skipped }, 'windows-hotfix').status).toBe(1);
});

// Run the actual write steps with a local gh substitute. Any attempted write is observable.
writeFileSync(join(tmp, 'gh'), `#!/bin/bash
set -euo pipefail
command=$1
subcommand=$2
if [[ "$command $subcommand" == "release view" ]]; then
  [[ "\${DRAFT:-true}" == unavailable ]] && exit 1
  if printf '%s\n' "$@" | grep -q -- '--json'; then
    if printf '%s\n' "$@" | grep -q 'assets'; then
      if [[ -n "\${ASSETS:-}" ]]; then printf '%s\n' "\$ASSETS"; else printf '%s\n' '{"assets":[]}'; fi
    else echo "\${DRAFT:-true}"; fi
  fi
  exit 0
fi
if [[ "$command $subcommand" == "release download" ]]; then
  shift 2
  tag=$1
  shift
  dir=''
  had_pattern=0
  while (($#)); do
    case "$1" in
      --dir) dir=$2; shift 2 ;;
      --pattern)
        pattern=$2
        had_pattern=1
        if compgen -G "$RECEIPT_STORE/$pattern" >/dev/null; then
          cp "$RECEIPT_STORE"/$pattern "$dir/"
        elif compgen -G "fixtures/$pattern" >/dev/null; then
          cp fixtures/$pattern "\${RUNNER_TEMP:-.}/"
        else
          exit 1
        fi
        shift 2 ;;
      *) shift ;;
    esac
  done
  dir=\${dir:-.}
  if ((had_pattern == 0)); then cp fixtures/* "$dir/"; fi
  exit 0
fi
if [[ "$command $subcommand" == "release upload" ]]; then
  tag=$3
  for arg in "\${@:4}"; do
    [[ "$arg" == --* ]] && continue
    [[ "\${GH_UPLOAD_FAIL:-}" == 1 ]] && exit 1
    [[ "\${GH_RECEIPT_UPLOAD_FAIL:-}" == 1 && "$(basename "$arg")" == storyflow-release-receipt-*.json ]] && exit 1
    if [[ -f "$arg" ]]; then cp "$arg" "\$RECEIPT_STORE/$(basename "$arg")"; fi
    printf 'UPLOAD %s %s\n' "$tag" "$(basename "$arg")" >> "$GH_LOG"
  done
  printf 'WRITE upload\n'
  exit 0
fi
printf 'WRITE %s\n' "$subcommand"
`, { mode: 0o755 });
writeFileSync(join(simulationRoot, 'gh'), readFileSync(join(tmp, 'gh')), { mode: 0o755 });

const writers = Object.entries(jobs).flatMap(([name, job]) =>
  (job.steps ?? []).filter(step => /--clobber|gh release edit .*--title/.test(step.run)).map(step => ({ name, step })),
);

function writeStep(script: string, draft: string, profile = 'full') {
  return run(`
    mkdir -p apps/electron/release
    touch apps/electron/release/Storyflow-x64.exe
  ` + script, { DRAFT: draft, RELEASE_PROFILE: profile });
}

test('every metadata edit and clobber checks the live draft state, including after creation', () => {
  expect(writers).toHaveLength(4);
  for (const { step } of writers) {
    expect(step.env.RELEASE_PROFILE).toContain('inputs.release_profile');
    // arm64 is checked after its upload, so a macOS hotfix must not touch a public release either.
    for (const profile of ['full', 'macos-hotfix']) {
      for (const draft of ['false', 'unavailable']) {
        const result = writeStep(step.run, draft, profile);
        // The initial existence check can attempt draft creation, never edit or upload.
        expect(result.stdout).not.toMatch(/WRITE (edit|upload)/);
        if (!result.stdout.includes('WRITE create')) expect(result.status).toBe(1);
      }
      expect(writeStep(step.run, 'true', profile).stdout).toMatch(/WRITE (edit|upload)/);
    }
    expect(writeStep(step.run, 'false', 'windows-hotfix').stdout).toMatch(/WRITE (edit|upload)/);
  }
});

const publish = jobs['publish-r2'];
const download = publish.steps.find(step => step.name === 'Download release assets')!;
const verify = jobs['verify-release'];
const fixtureNames = [
  'Storyflow-arm64.dmg', 'Storyflow-arm64.zip', 'Storyflow-arm64.dmg.blockmap', 'Storyflow-arm64.zip.blockmap',
  'latest-mac.yml', 'latest-mac-arm64.yml', 'latest.yml', 'Storyflow-x64.exe',
  'install-app.sh', 'install-app.ps1', 'whats-new.json', 'Storyflow-x64.exe.blockmap',
];

function snapshot() {
  const digest = 'sha256:' + Bun.SHA256.hash('original', 'hex');
  const assets = fixtureNames.map(name => ({ name, digest }));
  const verified = run(verify.steps.find(step => step.id === 'verify')!.run, { ASSETS: JSON.stringify({ assets }) });
  expect(verified.status).toBe(0);
  return readFileSync(join(tmp, 'output'), 'utf8').trim().split('\n').pop()!.split('=')[1];
}

function redownload(fingerprint: string, verified = '123/abc', change = '') {
  return run(`
    rm -rf fixtures .release-assets
    mkdir fixtures
    for file in ${fixtureNames.join(' ')}; do printf original > "fixtures/$file"; done
    ${change}
  ` + download.run, { VERIFIED: verified, VERIFIED_ASSETS: fingerprint });
}

test('publication rechecks the exact verified files before either channel, including on R2 recovery', () => {
  expect(publish.steps.indexOf(download)).toBeLessThan(publish.steps.findIndex(s => s.name === 'Publish GitHub Release'));
  expect(download.env.VERIFIED).toBe('${{ needs.verify-release.outputs.verified }}');
  expect(download.env.VERIFIED_ASSETS).toBe('${{ needs.verify-release.outputs.assets }}');
  expect(verify.outputs).toEqual({
    verified: '${{ github.run_id }}/${{ github.sha }}', assets: '${{ steps.verify.outputs.assets }}',
    arm64_sha256: '${{ steps.verify.outputs.arm64_sha256 }}',
  });
  const fingerprint = snapshot();
  expect(redownload(fingerprint).status).toBe(0);
  for (const source of ['122/abc', '123/old', '']) expect(redownload(fingerprint, source).status).toBe(1);
  for (const change of ['rm fixtures/latest.yml', 'touch fixtures/extra', 'echo changed > fixtures/Storyflow-x64.exe']) {
    expect(redownload(fingerprint, '123/abc', change).stdout).toContain('differ');
  }
  const alreadyPublic = run(publish.steps.find(s => s.name === 'Publish GitHub Release')!.run, { DRAFT: 'false' });
  expect(alreadyPublic.status).toBe(0);
  expect(alreadyPublic.stdout).not.toContain('WRITE');
});

const launch = jobs[LAUNCHES[0]];
const install = launch.steps.find(step => step.name === 'Install the signed package from the draft')!;
const packageSha = Bun.SHA256.hash('original', 'hex');

// Real download and checksum; macOS-only tools are replaced and can be told to fail.
function installPackage(sha: string, { change = '', broken = '' } = {}) {
  return run(`
    rm -rf fixtures dmg Storyflow.app Storyflow-arm64.dmg
    mkdir fixtures
    printf original > fixtures/Storyflow-arm64.dmg
    ${change}
    tool() { echo "RAN $1"; [[ "$1" != "$BROKEN" ]]; }
    hdiutil() { tool hdiutil; }; ditto() { tool ditto; }; codesign() { tool codesign; }
    spctl() { tool spctl; }; xcrun() { tool xcrun; }
  ` + install.run, { ARM64_SHA256: sha, BROKEN: broken });
}

test('the launch check runs the exact signed DMG from the draft and never rebuilds or writes', () => {
  expect(install.env.ARM64_SHA256).toBe('${{ needs.verify-release.outputs.arm64_sha256 }}');
  snapshot();
  expect(output('arm64_sha256')).toBe(packageSha);
  const installed = installPackage(packageSha);
  expect(installed.status).toBe(0);
  for (const tool of ['hdiutil', 'ditto', 'codesign', 'spctl', 'xcrun']) {
    expect(installed.stdout).toContain('RAN ' + tool);
    expect(installPackage(packageSha, { broken: tool }).status).not.toBe(0);
  }
  for (const mismatch of [
    installPackage(packageSha, { change: 'printf changed > fixtures/Storyflow-arm64.dmg' }),
    installPackage('0'.repeat(64)), installPackage(''),
  ]) {
    expect(mismatch.status).toBe(1);
    expect(mismatch.stdout).toContain('differs from verify-release');
    expect(mismatch.stdout).not.toContain('RAN');
  }
  expect(launch.steps.map(step => step.run ?? '').join('\n')).not.toMatch(/electron:dist|gh release (upload|edit|create)/);
});

test('launch attempts share one definition, hide the token from the app and cannot mistake a hang for a missed runner', () => {
  for (const [index, name] of LAUNCHES.entries()) {
    expect(jobs[name].steps).toBe(launch.steps);
    expect(jobs[name]['runs-on']).toBe('macos-latest');
    // The shared steps read this output, so every attempt has to depend on it directly.
    expect([jobs[name].needs].flat()).toEqual(['verify-release', ...LAUNCHES.slice(index ? index - 1 : 0, index)]);
    // Job timeouts report "cancelled", which would queue another attempt. Step timeouts report "failure".
    const limits = jobs[name].steps.filter(step => step.run && step.name !== 'Install dependencies').map(step => step['timeout-minutes']);
    expect(limits).toHaveLength(3);
    expect(limits.every(limit => limit! > 0)).toBe(true);
    expect(limits.reduce<number>((sum, limit) => sum + limit!, 0)).toBeLessThan(jobs[name]['timeout-minutes']);
  }
  expect(launch.steps[0].with!['persist-credentials']).toBe(false);
  expect(launch.steps.filter(step => /github\.token|secrets\./.test(JSON.stringify(step))).map(step => step.name))
    .toEqual(['Install dependencies', install.name]);
});

type Outcome = { result: string; outputs?: { build?: string; attempt?: string; verified?: string; assets?: string; arm64_sha256?: string } };
type Results = Record<string, Outcome>;

// Job conditions here use only comparisons, booleans and the two status functions.
// Preserve implicit success() only for expressions without a status function.
function enabled(job: Job, needs: Results, failed: boolean, stopped: boolean, profile: string) {
  const condition = job.if?.trim().slice(3, -2) ?? 'true';
  if (!/failure\(\)|cancelled\(\)/.test(condition) &&
      Object.values(needs).some(value => value.result !== 'success')) return false;
  const expression = condition.replace(/needs\.([\w-]+)/g, 'needs["$1"]');
  return Function('needs', 'failure', 'cancelled', 'github', 'inputs', 'return (' + expression + ')')(
    needs, () => failed, () => stopped, { event_name: 'workflow_dispatch', run_attempt: '2' }, { release_profile: profile },
  );
}

// missed: how many launch attempts get no Apple silicon runner.
function attempt({
  previous, only, fault, missed = 0, published = false, profile = 'full', stopped = false, executeSteps = false,
}: {
  previous?: Results; only?: string; fault?: string; missed?: number;
  published?: boolean; profile?: string; stopped?: boolean; executeSteps?: boolean;
}) {
  const round = previous ? '2' : '1';
  const results: Results = {};
  const scheduled = new Set<string>();
  const failed = new Set<string>();
  function visit(name: string): Outcome {
    if (results[name]) return results[name];
    const job = jobs[name];
    const parents = [job.needs ?? []].flat();
    const needs: Results = Object.fromEntries(parents.map(id => [id, visit(id)]));
    const inheritedFailure = parents.some(id => failed.has(id));
    if (inheritedFailure) failed.add(name);
    // A selective rerun carries forward unaffected jobs and their original outputs.
    // Re-running one job also re-runs the jobs that depend on it.
    const selected = only && only !== 'failed' ? name === only || parents.some(id => scheduled.has(id)) :
      !only || ['failure', 'cancelled'].includes(previous![name].result) || parents.some(id => scheduled.has(id));
    if (!selected) return results[name] = previous![name];
    scheduled.add(name);
    if (!enabled(job, needs, inheritedFailure, stopped, profile)) return results[name] = skipped;
    if (LAUNCHES.includes(name) && LAUNCHES.indexOf(name) < missed) return results[name] = cancelled;
    function fail() {
      failed.add(name);
      return results[name] = { result: 'failure' };
    }
    if (name === fault) return fail();
    if (published) {
      for (const writer of writers.filter(writer => writer.name === name)) {
        const result = writeStep(writer.step.run, 'false', profile);
        expect(result.stdout).not.toContain('WRITE');
        if (result.status !== 0) return fail();
      }
    }
    const outputs: NonNullable<Outcome['outputs']> = {};
    if (name.startsWith('build-')) {
      if (executeSteps && (name === 'build-arm64' || name === 'build-windows')) {
        const packageRun = executePackageJob(name, profile, { GITHUB_RUN_ATTEMPT: round });
        if (packageRun.uploadResult.status !== 0) return fail();
      }
      outputs.build = '123/' + round + '/abc';
    }
    if (name === 'check-packages') {
      const result = run(gate.steps[0].run, {
        GITHUB_RUN_ATTEMPT: round, BUILDS: JSON.stringify(needs), PROFILE: profile,
      });
      if (result.status !== 0) return fail();
      outputs.attempt = round;
    }
    if (name === 'verify-release') {
      const result = run(verify.steps[0].run, {
        GITHUB_RUN_ATTEMPT: round, PACKAGE_ATTEMPT: needs['check-packages'].outputs?.attempt ?? '',
      });
      if (result.status !== 0) {
        expect(result.stdout).toContain('Re-run all jobs');
        return fail();
      }
      outputs.verified = '123/abc';
      outputs.assets = snapshot();
      outputs.arm64_sha256 = output('arm64_sha256');
    }
    if (LAUNCHES.includes(name) && installPackage(needs['verify-release'].outputs!.arm64_sha256!).status !== 0) return fail();
    if (name === 'publish-r2') {
      const receipt = needs['verify-release'].outputs!;
      if (redownload(receipt.assets!, receipt.verified!).status !== 0) return fail();
    }
    return results[name] = { result: 'success', outputs };
  }
  for (const name of Object.keys(jobs)) visit(name);
  return results;
}

test('the full attempt simulator runs the workflow package scripts and reuses both receipts on rerun', () => {
  clearWorkflowWorkspace(true);
  const first = attempt({ executeSteps: true });
  expect(first['build-arm64'].result).toBe('success');
  expect(first['build-windows'].result).toBe('success');
  expect(existsSync(join(simulationStore, 'storyflow-release-receipt-darwin-arm64.json'))).toBe(true);
  expect(existsSync(join(simulationStore, 'storyflow-release-receipt-win32-x64.json'))).toBe(true);

  const rerun = attempt({ previous: first, executeSteps: true });
  expect(rerun['publish-r2'].result).toBe('success');
  expect(rerun['build-arm64'].result).toBe('success');
  expect(rerun['build-windows'].result).toBe('success');
});

for (const fault of Object.keys(jobs)) {
  test('rerun failed jobs and all jobs after failure of ' + fault, () => {
    const first = attempt({ fault, missed: Math.max(0, LAUNCHES.indexOf(fault)) });
    if (fault !== 'publish-r2') expect(first['publish-r2'].result).toBe('skipped');
    expect(first[fault].result).toBe('failure');
    const published = fault === 'publish-r2'; // R2 failed after GitHub went public
    for (const only of ['failed', undefined] as const) {
      const next = attempt({ previous: first, only, published });
      const failures = Object.keys(next).filter(id => next[id].result === 'failure');
      let expectedFailure: string | undefined;
      if (!only && published) expectedFailure = 'create-release';
      if (only && /^(build-|check-)/.test(fault)) expectedFailure = 'check-packages';
      if (only && ['validate', 'verify-managed-auth', 'verify-market-contracts', 'verify-release'].includes(fault)) {
        expectedFailure = 'verify-release';
      }
      expect(failures).toEqual(expectedFailure ? [expectedFailure] : []);
      expect(next['publish-r2'].result).toBe(expectedFailure ? 'skipped' : 'success');
    }
  });
}

const builds = gate.needs as string[];

test('a missed runner queues the next launch check and publishes the same packages', () => {
  for (const missed of [0, 1, 2]) {
    const result = attempt({ missed });
    expect(LAUNCHES.map(name => result[name].result)).toEqual(
      LAUNCHES.map((_, index) => index < missed ? 'cancelled' : index === missed ? 'success' : 'skipped'));
    expect(result['publish-r2'].result).toBe('success');
    // Selecting the cancelled attempts after publication repeats the check, never a build or a write.
    const again = attempt({ previous: result, only: 'failed', published: true });
    for (const name of [...builds, 'create-release', 'verify-release']) expect(again[name]).toBe(result[name]);
    expect(again['publish-r2'].result).toBe('success');
    // A full rerun must not replace public files.
    const rebuilt = attempt({ previous: result, published: true });
    expect(rebuilt['create-release'].result).toBe('failure');
    expect(rebuilt['publish-r2'].result).toBe('skipped');
  }
});

test('without any runner the release stays a draft, and rerunning only the launch check publishes it', () => {
  const waiting = attempt({ missed: 3 });
  for (const name of [...builds, 'verify-release']) expect(waiting[name].result).toBe('success');
  expect(waiting['publish-r2'].result).toBe('skipped');
  expect(attempt({ previous: waiting, only: 'publish-r2' })['publish-r2'].result).toBe('skipped');
  for (const only of ['failed', ...LAUNCHES]) {
    const missed = Math.max(0, LAUNCHES.indexOf(only)); // attempts before the selected one stay cancelled
    const resumed = attempt({ previous: waiting, only, missed });
    expect(resumed['publish-r2'].result).toBe('success');
    for (const name of [...builds, 'verify-release']) expect(resumed[name]).toBe(waiting[name]);
  }
});

test('a failed launch check blocks publication without another attempt', () => {
  for (const [missed, fault] of LAUNCHES.entries()) {
    const result = attempt({ missed, fault });
    expect(result[fault].result).toBe('failure');
    for (const later of LAUNCHES.slice(missed + 1)) expect(result[later].result).toBe('skipped');
    expect(result['publish-r2'].result).toBe('skipped');
  }
});

test('a build failure or a missed Intel runner stops before the launch check', () => {
  for (const fault of builds) {
    const result = attempt({ fault });
    expect(result['verify-arm64-1'].result).toBe('skipped');
    expect(result['publish-r2'].result).toBe('skipped');
  }
  const gone = packages({ 'build-arm64': cancelled });
  expect(gone.status).toBe(1);
  expect(gone.stdout).toContain('Missing successful build-arm64 upload');
});

test('workflow cancellation stops retries and only a Windows hotfix may skip the launch check', () => {
  const results = (verify: Outcome): Results => ({
    'verify-release': success, 'verify-arm64-1': verify, 'verify-arm64-2': skipped, 'verify-arm64-3': skipped,
  });
  expect(enabled(jobs['verify-arm64-2'], results(cancelled), false, true, 'full')).toBe(false);
  for (const profile of ['full', 'macos-hotfix']) {
    expect(enabled(jobs['publish-r2'], results(skipped), false, false, profile)).toBe(false);
    expect(enabled(jobs['publish-r2'], results(success), false, false, profile)).toBe(true);
    expect(enabled(jobs['publish-r2'], results(success), true, false, profile)).toBe(false);
  }
  const windows = attempt({ profile: 'windows-hotfix' });
  for (const name of ['build-arm64', ...LAUNCHES]) expect(windows[name].result).toBe('skipped');
  expect(windows['publish-r2'].result).toBe('success');

  const mac = attempt({ profile: 'macos-hotfix', missed: 1 });
  expect(mac['build-windows'].result).toBe('skipped');
  expect(mac['verify-arm64-2'].result).toBe('success');
  expect(mac['publish-r2'].result).toBe('success');
  // A public release has to go back to draft before a macOS hotfix can replace its files.
  expect(attempt({ profile: 'macos-hotfix', published: true })['create-release'].result).toBe('failure');
});

test('R2 recovery republishes the verified files without rebuilding', () => {
  for (const profile of ['full', 'macos-hotfix', 'windows-hotfix']) {
    const partial = attempt({ profile, fault: 'publish-r2' });
    for (const only of ['publish-r2', 'failed']) {
      const resumed = attempt({ previous: partial, only, profile, published: true });
      expect(resumed['publish-r2'].result).toBe('success');
      for (const name of [...builds, 'verify-release']) expect(resumed[name]).toBe(partial[name]);
    }
  }
});

test('full draft package jobs consult real receipts while hotfix jobs bypass reuse', () => {
  for (const [name, platform] of [['build-arm64', 'darwin-arm64'], ['build-windows', 'win32-x64']] as const) {
    const job = jobs[name];
    const reuse = job.steps.find(step => step.name === `Check for reusable ${name === 'build-arm64' ? 'macOS' : 'Windows'} package receipt`)!;
    expect(reuse.run).toBe(`bun scripts/release-receipt.ts reuse --platform=${platform}`);
    expect(reuse.if).toContain("inputs.release_profile == 'full'");
    const upload = job.steps.find(step => step.id === 'upload')!;
    expect(upload.run).toContain('REUSED');
    expect(job.steps.some(step => step.run?.includes(`bun scripts/release-receipt.ts write --platform=${platform}`))).toBe(true);
  }
  for (const profile of ['macos-hotfix', 'windows-hotfix']) {
    for (const name of ['build-arm64', 'build-windows']) {
      const reuse = jobs[name].steps.find(step => step.name?.startsWith('Check for reusable'))!;
      expect(reuse.if).toContain("inputs.release_profile == 'full'");
      expect(enabled(reuse as Job, {}, false, false, profile)).toBe(false);
    }
  }
});

const packageFiles = {
  'build-arm64': [
    'Storyflow-arm64.dmg', 'Storyflow-arm64.zip', 'Storyflow-arm64.dmg.blockmap',
    'Storyflow-arm64.zip.blockmap', 'latest-mac.yml', 'latest-mac-arm64.yml',
  ],
  'build-windows': ['Storyflow-x64.exe', 'Storyflow-x64.exe.blockmap', 'latest.yml'],
} as const;

function clearWorkflowWorkspace(clearStore = false) {
  rmSync(join(simulationWorkspace, 'apps/electron/release'), { recursive: true, force: true });
  mkdirSync(join(simulationWorkspace, 'apps/electron/release'), { recursive: true });
  rmSync(join(simulationRoot, 'output'), { force: true });
  rmSync(join(simulationRoot, 'gh.log'), { force: true });
  if (clearStore) {
    rmSync(simulationStore, { recursive: true, force: true });
    mkdirSync(simulationStore);
  }
}

function packageEnvironment(platform: keyof typeof packageFiles, profile: string, extra: Record<string, string> = {}) {
  return {
    DRAFT: 'true', RELEASE_PROFILE: profile, RELEASE_TAG: 'v1.2.3', GITHUB_SHA: 'abc',
    GH_LOG: join(tmp, 'gh.log'), GITHUB_EVENT_NAME: 'workflow_dispatch',
    CRAFT_REQUIRE_MAC_SIGNING: platform === 'build-arm64' ? '1' : '',
    CRAFT_SKIP_INSTALL: '1', CRAFT_CLIENT_AUTH_REQUIRED: 'true',
    CRAFT_CLIENT_AUTH_BROKER_URL: 'broker-a', CRAFT_CLIENT_FEISHU_APP_ID: 'feishu-a',
    CRAFT_CLIENT_NEON_AUTH_BASE_URL: 'neon-a',
    CRAFT_CLIENT_NEON_AUTH_USERNAME_EMAIL_DOMAIN: 'example-a.test',
    CRAFT_CLIENT_NEON_AUTH_SIGN_UP_ENABLED: 'false',
    ...extra,
  };
}

function executePackageJob(name: keyof typeof packageFiles, profile = 'full', extra: Record<string, string> = {}, expectUpload = true) {
  clearWorkflowWorkspace();
  for (const file of packageFiles[name]) {
    writeFileSync(join(simulationWorkspace, 'apps/electron/release', file), `${name}:${file}`);
  }
  const job = jobs[name];
  const platform = name === 'build-arm64' ? 'darwin-arm64' : 'win32-x64';
  const reuse = job.steps.find(step => step.name?.startsWith('Check for reusable'))!;
  const upload = job.steps.find(step => step.id === 'upload')!;
  const writer = job.steps.find(step => step.name?.startsWith('Write '))!;
  const env = packageEnvironment(name, profile, extra);
  let reused = 'false';
  if (profile === 'full') {
    const reusedResult = simulationRun(reuse.run, env);
    expect(reusedResult.status).toBe(0);
    reused = simulationOutput('reused') ?? 'false';
  }
  const uploadResult = simulationRun(upload.run, { ...env, REUSED: reused });
  if (expectUpload) expect(uploadResult.status).toBe(0);
  if (profile === 'full' && reused !== 'true' && uploadResult.status === 0) {
    const receiptResult = simulationRun(writer.run, env);
    expect(receiptResult.status).toBe(0);
  }
  return { reused, platform, uploadResult };
}

test('a full draft round executes the real reuse, upload, and receipt steps for one or both platforms', () => {
  clearWorkflowWorkspace(true);
  const firstMac = executePackageJob('build-arm64');
  const firstWindows = executePackageJob('build-windows');
  expect(firstMac.reused).toBe('false');
  expect(firstWindows.reused).toBe('false');
  expect(readFileSync(join(simulationStore, 'storyflow-release-receipt-darwin-arm64.json'), 'utf8')).toContain('darwin-arm64');
  expect(readFileSync(join(simulationStore, 'storyflow-release-receipt-win32-x64.json'), 'utf8')).toContain('win32-x64');

  const secondMac = executePackageJob('build-arm64');
  const secondWindows = executePackageJob('build-windows');
  expect(secondMac.reused).toBe('true');
  expect(secondWindows.reused).toBe('true');
  expect(existsSync(join(simulationRoot, 'gh.log')) ? readFileSync(join(simulationRoot, 'gh.log'), 'utf8') : '')
    .not.toContain('storyflow-release-receipt-');
});

test('a changed build variable rebuilds only that platform and a failed upload has no receipt to reuse', () => {
  clearWorkflowWorkspace(true);
  executePackageJob('build-arm64');
  executePackageJob('build-windows');
  expect(executePackageJob('build-arm64', 'full', { CRAFT_CLIENT_AUTH_BROKER_URL: 'broker-b' }).reused).toBe('false');
  expect(executePackageJob('build-windows').reused).toBe('true');

  clearWorkflowWorkspace(true);
  const failedUpload = executePackageJob('build-windows', 'full', { GH_UPLOAD_FAIL: '1' }, false);
  expect(failedUpload.uploadResult.status).not.toBe(0);
  expect(existsSync(join(simulationStore, 'storyflow-release-receipt-win32-x64.json'))).toBe(false);
});

test('hotfix and public reruns bypass receipt writers while a receipt write failure stays non-blocking', () => {
  clearWorkflowWorkspace(true);
  const hotfix = executePackageJob('build-windows', 'windows-hotfix');
  expect(hotfix.reused).toBe('false');
  expect(existsSync(join(simulationStore, 'storyflow-release-receipt-win32-x64.json'))).toBe(false);

  clearWorkflowWorkspace(true);
  const writeFailure = executePackageJob('build-windows', 'full', { GH_RECEIPT_UPLOAD_FAIL: '1' });
  expect(writeFailure.uploadResult.status).toBe(0);
  expect(existsSync(join(simulationStore, 'storyflow-release-receipt-win32-x64.json'))).toBe(false);

  clearWorkflowWorkspace(true);
  const publicRerun = executePackageJob('build-windows', 'full', { DRAFT: 'false' }, false);
  expect(publicRerun.uploadResult.status).not.toBe(0);
  expect(existsSync(join(simulationStore, 'storyflow-release-receipt-win32-x64.json'))).toBe(false);
});

test('manual draft and hotfix updates do not require a tag API lookup', () => {
  const create = jobs['create-release'].steps.find(step => step.name === 'Create GitHub Release')!;
  for (const profile of ['full', 'windows-hotfix', 'macos-hotfix']) {
    const result = run(create.run, {
      GITHUB_EVENT_NAME: 'workflow_dispatch', RELEASE_PROFILE: profile, DRAFT: 'true',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('WRITE edit');
  }
});

test('receipt writers are limited to full release runs', () => {
  for (const name of ['build-arm64', 'build-windows']) {
    const step = jobs[name].steps.find(step => step.name?.startsWith('Write '))!;
    expect(step.if).toContain("inputs.release_profile == 'full'");
  }
});
