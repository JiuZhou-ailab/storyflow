// input: Release job graph and simulated Actions job records
// output: Regression checks for arm64 allocation retries, the Intel fallback and release gating
// pos: Exercise the actual workflow scripts without triggering a release

import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';

type Job = {
  needs: string | string[];
  if: string;
  'runs-on': string;
  steps: { name: string; if?: string; env: Record<string, string>; run: string; id?: string }[];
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
const gate = jobs['check-packages'];
const stamp = '123/2/abc';
const success = { result: 'success', outputs: { build: stamp } };
const skipped = { result: 'skipped' };
const cancelled = { result: 'cancelled' };
// Four native allocations, then the Intel cross-build.
const CROSS = 5;
const arm64Order = (name: string) => name === 'build-arm64-cross' ? CROSS : Number(name.slice(-1));

function run(script: string, env: Record<string, string>) {
  return spawnSync('bash', ['-ec', script], {
    encoding: 'utf8',
    cwd: tmp,
    env: {
      PATH: tmp + ':' + process.env.PATH,
      RUNNER_TEMP: tmp, GITHUB_WORKSPACE: join(import.meta.dir, '../..'),
      GITHUB_OUTPUT: join(tmp, 'output'), RELEASE_TAG: 'v1', RELEASE_PROFILE: 'full',
      GITHUB_API_URL: 'https://api.github.com',
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', GITHUB_SHA: 'abc',
      ...env,
    },
  });
}

// Last value a step script wrote to GITHUB_OUTPUT.
function output(name: string) {
  return readFileSync(join(tmp, 'output'), 'utf8').trim().split('\n').filter(line => line.startsWith(name + '=')).pop()?.slice(name.length + 1);
}

function packages(attempt: number, overrides = {}, profile = 'full') {
  const builds = Object.fromEntries((gate.needs as string[]).map(name => {
    if (!name.startsWith('build-arm64-')) return [name, success];
    const n = arm64Order(name);
    return [name, n < attempt ? cancelled : n === attempt ? success : skipped];
  }));
  return run(gate.steps[0].run, { BUILDS: JSON.stringify({ ...builds, ...overrides }), PROFILE: profile });
}

test('only allocation checks read Actions and all retries share the same build steps', () => {
  for (let n = 1; n <= 3; n++) {
    const previous = `build-arm64-${n}`;
    const check = `check-allocation-${n}`;
    const next = jobs[`build-arm64-${n + 1}`];
    expect(jobs[check].needs).toBe(previous);
    expect(jobs[check].permissions).toEqual({ actions: 'read' });
    expect(jobs[check].steps[0].env.JOBS_TOKEN).toBe('${{ github.token }}');
    expect(next.needs).toBe(check);
    expect(next['runs-on']).toBe(n === 2 ? 'macos-latest' : 'macos-26');
    expect(next.steps).toBe(jobs['build-arm64-1'].steps);
    expect(jobs[check].steps).toBe(jobs['check-allocation-1'].steps);
  }
  expect(jobs['build-arm64-5']).toBeUndefined();
  expect(gate.permissions).toEqual({});
  expect(gate.outputs).toEqual({ attempt: '${{ github.run_attempt }}', arm64: '${{ steps.packages.outputs.arm64 }}' });
  expect(jobs['verify-release'].needs).toContain('check-packages');
  expect(jobs['verify-release'].if).toContain("needs.check-packages.result == 'success'");
  expect(jobs['verify-release'].steps[0].env.PACKAGE_ATTEMPT).toBe('${{ needs.check-packages.outputs.attempt }}');
  expect(jobs['publish-r2'].if).toContain("needs.verify-release.result == 'success'");
});

test('Intel fallback follows the fourth missed allocation and skips only checks that must run arm64 code', () => {
  const cross = jobs['build-arm64-cross'];
  const check = jobs['check-allocation-4'];
  expect(check.needs).toBe('build-arm64-4');
  expect(check.if).toBe(jobs['check-allocation-3'].if.replaceAll('build-arm64-3', 'build-arm64-4'));
  expect(check.permissions).toEqual({ actions: 'read' });
  expect(check.steps).toBe(jobs['check-allocation-1'].steps);
  expect(cross.needs).toBe('check-allocation-4');
  expect(cross['runs-on']).toBe('macos-15-intel');
  expect(cross.steps).toBe(jobs['build-arm64-1'].steps);
  expect(cross.steps.filter(step => step.if && step.if !== 'always()').map(step => [step.name, step.if])).toEqual([
    ['Run packaged core E2E', "${{ github.job != 'build-arm64-cross' }}"],
    ['Verify packaged Pi Extension loader', "${{ github.job != 'build-arm64-cross' }}"],
  ]);
});

test('only a unique zero-step cancellation without a runner qualifies for another allocation', () => {
  const job = { name: 'build-arm64-1', head_sha: 'abc', steps: [], runner_name: '', conclusion: 'cancelled' };
  function query(status: string, ...records: object[]) {
    return run(`
      curl() {
        [[ "$8" == */runs/123/attempts/2/jobs?per_page=100 && "$7" == "Authorization: Bearer token" ]] || return 1
        [[ "$STATUS" != offline ]] || return 1
        echo "$RECORDS" > "$3"
        echo "$STATUS"
      }
    ` + jobs['check-allocation-1'].steps[0].run, {
      JOBS_TOKEN: 'token', STATUS: status,
      PREVIOUS: JSON.stringify({ [job.name]: cancelled }), RECORDS: JSON.stringify({ jobs: records }),
    });
  }
  const check = (...records: object[]) => query('200', ...records).status;
  for (const status of ['403', '429', '500', 'offline']) {
    const failed = query(status, job);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain(status === 'offline' ? 'request failed' : 'HTTP ' + status);
  }
  expect(check(job)).toBe(0);
  expect(check()).toBe(1);
  expect(check(job, job)).toBe(1);
  for (const change of [{ steps: [{}] }, { runner_name: 'mac' }, { conclusion: 'failure' }, { head_sha: 'old' }]) {
    expect(check({ ...job, ...change })).toBe(1);
  }
});

test('each native attempt or the fallback can proceed with exactly one current upload per platform', () => {
  for (let n = 1; n <= CROSS; n++) {
    expect(packages(n).status).toBe(0);
    expect(output('arm64')).toBe(n === CROSS ? 'cross' : 'native');
  }
  expect(packages(2, { 'build-arm64-1': success }).status).toBe(1);
  expect(packages(CROSS, { 'build-arm64-4': success }).status).toBe(1);
  for (const name of gate.needs as string[]) {
    expect(jobs[name].outputs.build).toBe('${{ steps.upload.outputs.build }}');
    expect(jobs[name].steps.find(step => step.id === 'upload')?.run)
      .toMatch(/gh release upload.*\n\s*echo "build=\$GITHUB_RUN_ID\/\$GITHUB_RUN_ATTEMPT\/\$GITHUB_SHA"/);
  }
  for (const name of ['build-arm64-1', 'build-arm64-cross', 'build-x64', 'build-windows']) {
    const n = name === 'build-arm64-cross' ? CROSS : 1;
    for (const build of ['122/2/abc', '123/1/abc', '123/2/old']) {
      expect(packages(n, { [name]: { result: 'success', outputs: { build } } }).status).toBe(1);
    }
    expect(packages(n, { [name]: { result: 'failure' } }).status).toBe(1);
  }
});

test('exhaustion fails explicitly and hotfixes only require their own platform', () => {
  const exhausted = packages(CROSS + 1);
  expect(exhausted.status).toBe(1);
  expect(exhausted.stdout).toContain('allocation attempts exhausted (4/4) and the Intel fallback was cancelled');
  expect(packages(1, { 'build-windows': skipped }, 'macos-hotfix').status).toBe(0);
  expect(packages(0, { 'build-x64': skipped }, 'windows-hotfix').status).toBe(0);
  expect(output('arm64')).toBe('none');
  expect(packages(0, { 'build-x64': skipped }).status).toBe(1);
});

// Run the actual write steps with a local gh substitute. Any attempted write is observable.
writeFileSync(join(tmp, 'gh'), `#!/bin/bash
if [[ "$1" == api ]]; then
  [[ "$2" == "repos/owner/repo/commits/abc/statuses?per_page=100" && "$STATUSES" != unavailable ]] || exit 1
  echo "$STATUSES"
  exit
fi
case "$2" in
  view)
    if [[ "$5" == assets ]]; then echo "$ASSETS"
    elif [[ "$DRAFT" == unavailable ]]; then exit 1
    else echo "$DRAFT"; fi ;;
  download)
    if [[ "$4" == --dir ]]; then cp fixtures/* "$5/"; fi ;;
  *) echo "WRITE $2" ;;
esac
`, { mode: 0o755 });

const writers = Object.entries(jobs).flatMap(([name, job]) =>
  (job.steps ?? []).filter(step => /--clobber|gh release edit .*--title/.test(step.run)).map(step => ({ name, step })),
);

function writeStep(script: string, draft: string, profile = 'full') {
  return run(`
    mkdir -p apps/electron/release
    touch apps/electron/release/Storyflow-x64.exe
    python3() { :; }
    mktemp() { echo "$RUNNER_TEMP"; }
  ` + script, { DRAFT: draft, RELEASE_PROFILE: profile, MAC_ARCH: 'arm64' });
}

test('every metadata edit and clobber checks the live draft state, including after creation', () => {
  expect(writers).toHaveLength(10);
  for (const { step } of writers) {
    expect(step.env.RELEASE_PROFILE).toContain('inputs.release_profile');
    for (const draft of ['false', 'unavailable']) {
      const result = writeStep(step.run, draft);
      // The initial existence check can attempt draft creation, never edit or upload.
      expect(result.stdout).not.toMatch(/WRITE (edit|upload)/);
      if (!result.stdout.includes('WRITE create')) expect(result.status).toBe(1);
    }
    expect(writeStep(step.run, 'true').stdout).toMatch(/WRITE (edit|upload)/);
    for (const profile of ['macos-hotfix', 'windows-hotfix']) {
      expect(writeStep(step.run, 'false', profile).stdout).toMatch(/WRITE (edit|upload)/);
    }
  }
});

const publish = jobs['publish-r2'];
const download = publish.steps.find(step => step.name === 'Download release assets')!;
const verify = jobs['verify-release'];
const fixtureNames = [
  'Storyflow-arm64.dmg', 'Storyflow-arm64.zip', 'Storyflow-x64.dmg', 'Storyflow-x64.zip',
  'latest-mac.yml', 'latest-mac-arm64.yml', 'latest-mac-x64.yml', 'latest.yml', 'Storyflow-x64.exe',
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

type Status = { context: string; state: string; description?: string; created_at?: string; creator: { login: string; type: string } };
const confirm = jobs['confirm-arm64'];
const person = { login: 'tester', type: 'User' };
const packageSha = Bun.SHA256.hash('original', 'hex');
const launched: Status = { context: 'arm64-launch/' + packageSha, state: 'success', description: 'M2 / 15.2', creator: person };

function confirmation(statuses: Status[] | 'unavailable', arm64 = 'cross', sha = packageSha) {
  return run(confirm.steps[0].run, {
    ARM64_BUILD: arm64, ARM64_SHA256: sha, GITHUB_STEP_SUMMARY: join(tmp, 'summary'),
    STATUSES: typeof statuses === 'string' ? statuses : JSON.stringify(statuses),
  });
}

test('a cross-built package needs a person to confirm the exact DMG, and every unclear answer blocks', () => {
  expect(confirm.permissions).toEqual({ statuses: 'read' });
  expect(confirm.steps[0].env.ARM64_BUILD).toBe('${{ needs.check-packages.outputs.arm64 }}');
  expect(confirm.steps[0].env.ARM64_SHA256).toBe('${{ needs.verify-release.outputs.arm64_sha256 }}');
  snapshot();
  expect(output('arm64_sha256')).toBe(packageSha);

  const accepted = confirmation([{ ...launched, context: 'other' }, launched]);
  expect(accepted.status).toBe(0);
  expect(accepted.stdout).toContain('Confirmed by tester');
  for (const statuses of [
    [],
    [{ ...launched, creator: { login: 'release[bot]', type: 'Bot' } }],
    [{ ...launched, state: 'pending' }],
    [{ ...launched, context: 'arm64-launch/' + '0'.repeat(64) }],
    [{ ...launched, state: 'failure' }, launched], // newest first: a later rejection wins
    'unavailable' as const,
  ]) {
    const blocked = confirmation(statuses);
    expect(blocked.status).toBe(1);
    expect(blocked.stdout).toContain('stays a draft');
  }
  expect(confirmation([launched], 'cross', '').status).toBe(1);
  expect(confirmation([launched], '').status).toBe(1);
  for (const arm64 of ['native', 'none']) expect(confirmation('unavailable', arm64).status).toBe(0);
});

type Outcome = { result: string; outputs?: { build?: string; attempt?: string; arm64?: string; verified?: string; assets?: string; arm64_sha256?: string } };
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

function attempt({
  previous, only, fault, missed = 0, published = false, profile = 'full', stopped = false, statuses = [],
}: {
  previous?: Results; only?: 'failed' | 'publish-r2' | 'confirm-arm64'; fault?: string; missed?: number;
  published?: boolean; profile?: string; stopped?: boolean; statuses?: Status[];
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
    if (name.startsWith('build-arm64-') && arm64Order(name) <= missed) return results[name] = cancelled;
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
    if (name.startsWith('build-')) outputs.build = '123/' + round + '/abc';
    if (name === 'check-packages') {
      const result = run(gate.steps[0].run, {
        GITHUB_RUN_ATTEMPT: round, BUILDS: JSON.stringify(needs), PROFILE: profile,
      });
      if (result.status !== 0) return fail();
      outputs.attempt = round;
      outputs.arm64 = output('arm64');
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
    if (name === 'confirm-arm64') {
      const result = confirmation(statuses, needs['check-packages'].outputs!.arm64, needs['verify-release'].outputs!.arm64_sha256);
      if (result.status !== 0) return fail();
    }
    if (name === 'publish-r2') {
      const receipt = needs['verify-release'].outputs!;
      if (redownload(receipt.assets!, receipt.verified!).status !== 0) return fail();
    }
    return results[name] = { result: 'success', outputs };
  }
  for (const name of Object.keys(jobs)) visit(name);
  return results;
}

for (const fault of Object.keys(jobs)) {
  test('rerun failed jobs and all jobs after failure of ' + fault, () => {
    const missed = fault.startsWith('check-allocation-') ? Number(fault.slice(-1)) :
      fault.startsWith('build-arm64-') ? arm64Order(fault) - 1 : 0;
    const first = attempt({ fault, missed });
    if (fault !== 'publish-r2') expect(first['publish-r2'].result).toBe('skipped');
    expect(first[fault].result).toBe('failure');
    const published = fault === 'publish-r2'; // R2 failed after GitHub went public
    for (const only of ['failed', undefined] as const) {
      const next = attempt({ previous: first, only, published });
      const failures = Object.keys(next).filter(id => next[id].result === 'failure');
      if (!failures.length) expect(next['publish-r2'].result).toBe('success');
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

test('recovered allocation: never rebuild public assets, even when cancelled jobs are selected', () => {
  for (const missed of [1, 2, 3]) {
    const first = attempt({ missed });
    expect(first['publish-r2'].result).toBe('success');
    for (const only of ['failed', undefined] as const) {
      const next = attempt({ previous: first, only, published: true });
      expect(next[only ? 'build-arm64-1' : 'create-release'].result).toBe('failure');
      expect(next['publish-r2'].result).toBe('skipped');
    }
    const partial = attempt({ missed, fault: 'publish-r2' });
    const resumed = attempt({ previous: partial, only: 'publish-r2', published: true });
    expect(resumed['publish-r2'].result).toBe('success');
    expect(resumed['verify-release']).toBe(partial['verify-release']);
  }
});

test('workflow cancellation stops retries and both hotfix profiles keep their platform scope', () => {
  expect(attempt({ missed: 1, stopped: true })['check-allocation-1'].result).toBe('skipped');
  for (const profile of ['macos-hotfix', 'windows-hotfix']) {
    const first = attempt({ profile, fault: 'publish-r2' });
    expect(first[profile === 'macos-hotfix' ? 'build-windows' : 'build-arm64-1'].result).toBe('skipped');
    expect(attempt({ previous: first, only: 'failed', profile })['publish-r2'].result).toBe('success');
  }
  expect(attempt({ profile: 'macos-hotfix', missed: 1 })['check-allocation-1'].result).toBe('skipped');
});

test('fallback package stops as a draft until confirmed, then publishes without rebuilding', () => {
  const waiting = attempt({ missed: 4 });
  expect(waiting['build-arm64-cross'].result).toBe('success');
  expect(waiting['verify-release'].result).toBe('success');
  expect(waiting['confirm-arm64'].result).toBe('failure');
  expect(waiting['publish-r2'].result).toBe('skipped');
  for (const only of ['confirm-arm64', 'publish-r2'] as const) {
    expect(attempt({ previous: waiting, only })['publish-r2'].result).toBe('skipped');
  }

  const confirmed = attempt({ previous: waiting, only: 'confirm-arm64', statuses: [launched] });
  expect(confirmed['publish-r2'].result).toBe('success');
  expect(confirmed['verify-release']).toBe(waiting['verify-release']);
  expect(confirmed['build-arm64-cross']).toBe(waiting['build-arm64-cross']);

  const partial = attempt({ previous: waiting, only: 'confirm-arm64', statuses: [launched], fault: 'publish-r2' });
  expect(attempt({ previous: partial, only: 'publish-r2', published: true })['publish-r2'].result).toBe('success');
});

test('a real arm64 failure or a workflow cancellation never reaches the fallback', () => {
  for (let n = 1; n <= 4; n++) {
    for (const fault of [`build-arm64-${n}`, `check-allocation-${n}`]) {
      const result = attempt({ fault, missed: fault.startsWith('build') ? n - 1 : n });
      expect(result[fault].result).toBe('failure');
      expect(result['build-arm64-cross'].result).toBe('skipped');
      expect(result['publish-r2'].result).toBe('skipped');
    }
  }
  expect(attempt({ missed: 4, stopped: true })['build-arm64-cross'].result).toBe('skipped');
  expect(attempt({ missed: 4, profile: 'macos-hotfix' })['build-arm64-cross'].result).toBe('skipped');
  expect(attempt({})['build-arm64-cross'].result).toBe('skipped');
  const failed = attempt({ missed: 4, fault: 'build-arm64-cross', statuses: [launched] });
  expect(failed['check-packages'].result).toBe('skipped');
  expect(failed['publish-r2'].result).toBe('skipped');
});

test('exhaustion needs fresh sibling builds, a pre-publication failure can reuse verification', () => {
  const exhausted = attempt({ missed: CROSS });
  expect(exhausted['check-packages'].result).toBe('failure');
  expect(attempt({ previous: exhausted, only: 'failed' })['check-packages'].result).toBe('failure');
  expect(attempt({ previous: exhausted })['publish-r2'].result).toBe('success');
  const draft = attempt({ fault: 'publish-r2' });
  expect(attempt({ previous: draft, only: 'failed' })['publish-r2'].result).toBe('success');
  expect(attempt({ previous: draft })['publish-r2'].result).toBe('success');
});
