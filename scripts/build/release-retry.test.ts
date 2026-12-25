// input: Release job graph and simulated Actions job records
// output: Regression checks for arm64 allocation retries and release gating
// pos: Exercise the actual workflow scripts without triggering a release

import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';

type Job = {
  needs: string | string[];
  if: string;
  'runs-on': string;
  steps: { name: string; env: Record<string, string>; run: string; id?: string }[];
  outputs: { build: string };
  permissions: object;
};
const { jobs } = yaml.load(readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8')) as {
  jobs: Record<string, Job>;
};
const tmp = mkdtempSync(join(tmpdir(), 'release-retry-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const gate = jobs['check-packages'];
const stamp = '123/2/abc';
const success = { result: 'success', outputs: { build: stamp } };
const skipped = { result: 'skipped' };
const cancelled = { result: 'cancelled' };

function plan(overrides = {}) {
  return { result: 'success', outputs: { attempt: '2', arm64: 'true', intel: 'true', windows: 'true', ...overrides } };
}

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

function packages(attempt: number, overrides = {}, profile = 'full') {
  const builds = Object.fromEntries((gate.needs as string[]).map(name => {
    if (name === 'create-release') return [name, plan()];
    if (!name.startsWith('build-arm64-')) return [name, success];
    const n = Number(name.slice(-1));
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
  expect(gate.outputs).toEqual({ attempt: '${{ github.run_attempt }}' });
  expect(jobs['verify-release'].needs).toContain('check-packages');
  expect(jobs['verify-release'].if).toContain("needs.check-packages.result == 'success'");
  expect(jobs['verify-release'].steps[0].env.PACKAGE_ATTEMPT).toBe('${{ needs.check-packages.outputs.attempt }}');
  expect(jobs['publish-r2'].if).toContain("needs.verify-release.result == 'success'");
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

test('first through fourth success can proceed with exactly one current upload per platform', () => {
  for (let n = 1; n <= 4; n++) expect(packages(n).status).toBe(0);
  expect(packages(2, { 'build-arm64-1': success }).status).toBe(1);
  for (const name of gate.needs as string[]) {
    if (name === 'create-release') continue;
    expect(jobs[name].outputs.build).toBe('${{ steps.upload.outputs.build }}');
    expect(jobs[name].steps.find(step => step.id === 'upload')?.run)
      .toMatch(/(?:gh release upload|bun scripts\/release-artifacts\.ts upload).*\n\s*echo "build=\$GITHUB_RUN_ID\/\$GITHUB_RUN_ATTEMPT\/\$GITHUB_SHA"/);
  }
  for (const name of ['build-arm64-1', 'build-x64', 'build-windows']) {
    for (const build of ['122/2/abc', '123/1/abc', '123/2/old']) {
      expect(packages(1, { [name]: { result: 'success', outputs: { build } } }).status).toBe(1);
    }
    expect(packages(1, { [name]: { result: 'failure' } }).status).toBe(1);
  }
});

test('exhaustion fails explicitly and hotfixes only require their own platform', () => {
  const exhausted = packages(5);
  expect(exhausted.status).toBe(1);
  expect(exhausted.stdout).toContain('allocation attempts exhausted (4/4)');
  expect(packages(1, { 'build-windows': skipped }, 'macos-hotfix').status).toBe(0);
  expect(packages(0, { 'build-x64': skipped }, 'windows-hotfix').status).toBe(0);
  expect(packages(0, { 'build-x64': skipped }).status).toBe(1);
});

// Run the actual write steps with a local gh substitute. Any attempted write is observable.
writeFileSync(join(tmp, 'gh'), `#!/bin/bash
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
writeFileSync(join(tmp, 'bun'), `#!/bin/bash
# Keep workflow writer tests local. The real artifact script is exercised separately.
exit 0
`, { mode: 0o755 });

const writers = Object.entries(jobs).flatMap(([name, job]) =>
  (job.steps ?? []).filter(step => step.run?.includes('require-draft-release.sh')).map(step => ({ name, step })),
);

function writeStep(script: string, draft: string, profile = 'full') {
  return run(`
    mkdir -p apps/electron/release
    touch apps/electron/release/Storyflow-x64.exe
    python3() { if [[ "$2" == *merged.yml ]]; then cp latest-mac.yml "$2"; fi; }
    mktemp() { echo "$RUNNER_TEMP"; }
  ` + script.replace(/\$\{\{ env\.MAC_ARCH == 'arm64' && 'arm64' \|\| 'intel' \}\}/g, 'arm64'), {
    DRAFT: draft, RELEASE_PROFILE: profile, MAC_ARCH: 'arm64',
  });
}

test('every metadata edit and clobber checks the live draft state, including after creation', () => {
  expect(writers).toHaveLength(9);
  for (const { name, step } of writers) {
    expect(step.run).toContain('require-draft-release.sh');
    expect(step.env.RELEASE_PROFILE).toContain('inputs.release_profile');
    for (const draft of ['false', 'unavailable']) {
      const result = writeStep(step.run, draft);
      // The initial existence check can attempt draft creation, never edit or upload.
      expect(result.stdout).not.toMatch(/WRITE (edit|upload)/);
      if (!result.stdout.includes('WRITE create')) expect(result.status).toBe(1);
    }
    const successful = writeStep(step.run, 'true');
    if (/gh release (edit|upload)/.test(step.run)) expect(successful.stdout).toMatch(/WRITE (edit|upload)/);
    else expect(successful.status, `${name}: ${successful.stdout} ${successful.stderr}`).toBe(0);
    for (const profile of ['macos-hotfix', 'windows-hotfix']) {
      const hotfix = writeStep(step.run, 'false', profile);
      if (/gh release (edit|upload)/.test(step.run)) expect(hotfix.stdout).toMatch(/WRITE (edit|upload)/);
      else expect(hotfix.status).toBe(0);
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
    python3() { if [[ "$2" == *merged.yml ]]; then cp latest-mac.yml "$2"; fi; }
  ` + download.run, { VERIFIED: verified, VERIFIED_ASSETS: fingerprint });
}

test('publication rechecks the exact verified files before either channel, including on R2 recovery', () => {
  expect(publish.steps.indexOf(download)).toBeLessThan(publish.steps.findIndex(s => s.name === 'Publish GitHub Release'));
  expect(download.env.VERIFIED).toBe('${{ needs.verify-release.outputs.verified }}');
  expect(download.env.VERIFIED_ASSETS).toBe('${{ needs.verify-release.outputs.assets }}');
  expect(verify.outputs).toEqual({ verified: '${{ github.run_id }}/${{ github.sha }}', assets: '${{ steps.verify.outputs.assets }}' });
  const fingerprint = snapshot();
  const matching = redownload(fingerprint);
  if (matching.status !== 0) console.log('matching download failed', matching.status, matching.stdout, matching.stderr);
  expect(matching.status).toBe(0);
  for (const source of ['122/abc', '123/old', '']) expect(redownload(fingerprint, source).status).toBe(1);
  for (const change of ['rm fixtures/latest.yml', 'touch fixtures/extra', 'echo changed > fixtures/Storyflow-x64.exe']) {
    expect(redownload(fingerprint, '123/abc', change).stdout).toContain('differ');
  }
  const alreadyPublic = run(publish.steps.find(s => s.name === 'Publish GitHub Release')!.run, { DRAFT: 'false' });
  expect(alreadyPublic.status).toBe(0);
  expect(alreadyPublic.stdout).not.toContain('WRITE');
});

test('the current release plan reuses only matching receipts and never writes an already-public release', () => {
  const missingArm = { 'build-arm64-1': skipped };
  expect(packages(0, { ...missingArm, 'create-release': plan({ arm64: 'false' }) }).status).toBe(0);
  expect(packages(0, { ...missingArm, 'create-release': plan({ arm64: 'false', attempt: '1' }) }).status).toBe(1);
  expect(packages(0, { 'create-release': plan({ windows: 'false' }) }).status).toBe(1);
  expect(packages(3, {
    'build-x64': skipped,
    'build-windows': skipped,
    'create-release': plan({ intel: 'false', windows: 'false' }),
  }).status).toBe(0);
  const publishStep = publish.steps.find(s => s.name === 'Publish GitHub Release')!;
  const publicRun = run(publishStep.run, { DRAFT: 'false' });
  expect(publicRun.status).toBe(0);
  expect(publicRun.stdout).not.toContain('WRITE');
});

type Outcome = { result: string; outputs?: { build?: string; attempt?: string; verified?: string; assets?: string; arm64?: string; intel?: string; windows?: string } };
type Results = Record<string, Outcome>;

// Job conditions here use only comparisons, booleans and the two status functions.
// Preserve implicit success() only for expressions without a status function.
function enabled(job: Job, needs: Results, failed: boolean, stopped: boolean, profile: string, runAttempt: string) {
  const condition = job.if?.trim().slice(3, -2) ?? 'true';
  if (!/failure\(\)|cancelled\(\)/.test(condition) &&
      Object.values(needs).some(value => value.result !== 'success')) return false;
  const expression = condition.replace(/needs\.([\w-]+)/g, 'needs["$1"]');
  return Function('needs', 'failure', 'cancelled', 'github', 'inputs', 'return (' + expression + ')')(
    needs, () => failed, () => stopped, { event_name: 'workflow_dispatch', run_attempt: runAttempt }, { release_profile: profile },
  );
}

function attempt({
  previous, only, fault, missed = 0, published = false, profile = 'full', stopped = false,
}: {
  previous?: Results; only?: 'failed' | 'publish-r2'; fault?: string; missed?: number;
  published?: boolean; profile?: string; stopped?: boolean;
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
    const selected = only === 'publish-r2' ? name === only :
      !only || ['failure', 'cancelled'].includes(previous![name].result) || parents.some(id => scheduled.has(id));
    if (!selected) return results[name] = previous![name];
    scheduled.add(name);
    if (!enabled(job, needs, inheritedFailure, stopped, profile, round)) return results[name] = skipped;
    if (name.startsWith('build-arm64-') && Number(name.slice(-1)) <= missed) return results[name] = cancelled;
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
    if (name === 'create-release') {
      outputs.attempt = round;
      outputs.arm64 = 'true';
      outputs.intel = 'true';
      outputs.windows = 'true';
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
      fault.startsWith('build-arm64-') ? Number(fault.slice(-1)) - 1 : 0;
    const first = attempt({ fault, missed });
    if (fault !== 'publish-r2') expect(first['publish-r2'].result).toBe('skipped');
    expect(first[fault].result).toBe('failure');
    const published = fault === 'publish-r2'; // R2 failed after GitHub went public
    for (const only of ['failed', undefined] as const) {
      const next = attempt({ previous: first, only, published });
      const failures = Object.keys(next).filter(id => next[id].result === 'failure');
      const needsFullRerun = only === 'failed' &&
        ['validate', 'verify-managed-auth', 'verify-market-contracts', 'verify-release'].includes(fault);
      if (!failures.length) expect(next['publish-r2'].result).toBe(needsFullRerun ? 'skipped' : 'success');
      let expectedFailure: string | undefined;
      if (!only && published) expectedFailure = 'create-release';
      if (only && /^(build-|check-)/.test(fault)) expectedFailure = 'check-packages';
      if (only && !needsFullRerun && ['validate', 'verify-managed-auth', 'verify-market-contracts', 'verify-release'].includes(fault)) {
        expectedFailure = 'verify-release';
      }
      expect(failures).toEqual(expectedFailure ? [expectedFailure] : []);
      expect(next['publish-r2'].result).toBe(expectedFailure || needsFullRerun ? 'skipped' : 'success');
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

test('exhaustion needs fresh sibling builds, a pre-publication failure can reuse verification', () => {
  const exhausted = attempt({ missed: 4 });
  expect(exhausted['check-packages'].result).toBe('failure');
  expect(attempt({ previous: exhausted, only: 'failed' })['check-packages'].result).toBe('failure');
  expect(attempt({ previous: exhausted })['publish-r2'].result).toBe('success');
  const draft = attempt({ fault: 'publish-r2' });
  expect(attempt({ previous: draft, only: 'failed' })['publish-r2'].result).toBe('success');
  expect(attempt({ previous: draft })['publish-r2'].result).toBe('success');
});
