// input: Release job graph and simulated Actions job records
// output: Regression checks for arm64 allocation retries and release gating
// pos: Exercise the actual workflow scripts without triggering a release

import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

type Job = {
  needs: string | string[];
  if: string;
  'runs-on': string;
  steps: { run: string; id?: string }[];
  outputs: { build: string };
  permissions: object;
};
const { jobs } = yaml.load(readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8')) as {
  jobs: Record<string, Job>;
};
const gate = jobs['check-packages'];
const stamp = '123/2/abc';
const success = { result: 'success', outputs: { build: stamp } };
const skipped = { result: 'skipped' };
const cancelled = { result: 'cancelled' };

function run(script: string, env: Record<string, string>) {
  return spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      RUNNER_TEMP: '/tmp',
      GITHUB_API_URL: 'https://api.github.com',
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', GITHUB_SHA: 'abc',
      ...env,
    },
  });
}

function plan(overrides = {}) {
  return { result: 'success', outputs: { attempt: '2', arm64: 'true', intel: 'true', windows: 'true', ...overrides } };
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

test('only full releases retry a cancelled predecessor, never a failure or workflow cancellation', () => {
  for (let n = 1; n <= 3; n++) {
    const previous = `build-arm64-${n}`;
    const check = `check-allocation-${n}`;
    const next = jobs[`build-arm64-${n + 1}`];
    expect(jobs[check].needs).toBe(previous);
    expect(jobs[check].permissions).toEqual({ actions: 'read' });
    expect(jobs[check].if).toBe(
      "${{ !cancelled() && !failure() && needs." + previous + ".result == 'cancelled' && (github.event_name != 'workflow_dispatch' || inputs.release_profile == 'full') }}",
    );
    expect(next.needs).toBe(check);
    expect(next.if).toBe("${{ !cancelled() && !failure() && needs." + check + ".result == 'success' }}");
    expect(next['runs-on']).toBe(n === 2 ? 'macos-latest' : 'macos-26');
    expect(next.steps).toBe(jobs['build-arm64-1'].steps);
    expect(jobs[check].steps).toBe(jobs['check-allocation-1'].steps);
  }
  expect(jobs['build-arm64-5']).toBeUndefined();
  expect(gate.if).toBe('${{ !cancelled() && !failure() }}');
  expect(jobs['verify-release'].needs).toContain('check-packages');
  expect(jobs['verify-release'].if).toContain("needs.check-packages.result == 'success'");
  expect(jobs['verify-release'].if).toContain('needs.check-packages.outputs.attempt == github.run_attempt');
  expect(jobs['publish-r2'].if).toContain("needs.verify-release.result == 'success'");
});

test('only a unique zero-step cancellation without a runner qualifies for another allocation', () => {
  const job = { name: 'build-arm64-1', head_sha: 'abc', steps: [], runner_name: '', conclusion: 'cancelled' };
  function check(...records: object[]) {
    return run(
      'curl() { echo "$RECORDS" > "$3"; echo 200; }\n' +
      jobs['check-allocation-1'].steps[0].run,
      { STATUS: '200', PREVIOUS: JSON.stringify({ [job.name]: cancelled }), RECORDS: JSON.stringify({ jobs: records }) },
    ).status;
  }
  expect(check(job)).toBe(1);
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
      .toMatch(/(?:bun scripts\/release-artifacts\.ts upload|gh release upload).*\n\s*echo "build=\$GITHUB_RUN_ID\/\$GITHUB_RUN_ATTEMPT\/\$GITHUB_SHA"/);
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

test('only the current plan permits skipping previously verified builds', () => {
  const missingArm = { 'build-arm64-1': skipped };
  expect(packages(0, { ...missingArm, 'create-release': plan({ arm64: 'false' }) }).status).toBe(0);
  expect(packages(0, { ...missingArm, 'create-release': plan({ arm64: 'false', attempt: '1' }) }).status).toBe(1);
  expect(packages(0, { 'create-release': plan({ windows: 'false' }) }).status).toBe(1);
  expect(packages(3, { 'build-x64': skipped, 'build-windows': skipped,
    'create-release': plan({ intel: 'false', windows: 'false' }) }).status).toBe(0);
  for (const [job, key] of Object.entries({ 'build-arm64-1': 'arm64', 'build-x64': 'intel', 'build-windows': 'windows' })) {
    expect(jobs[job].if).toContain("needs.create-release.outputs." + key + " == 'true'");
  }
});


test('allocation checks authenticate and fail closed on API errors', () => {
  const job = { name: 'build-arm64-1', head_sha: 'abc', steps: [], runner_name: '', conclusion: 'cancelled' };
  const script = jobs['check-allocation-1'].steps[0].run;
  const runQuery = (status: string) => run(
    'curl() { [[ "$4" == */runs/123/attempts/2/jobs?per_page=100 && "$2" == "Authorization: Bearer token" ]] || return 1; printf %s "$STATUS"; return 0; }\n' + script,
    { JOBS_TOKEN: 'token', STATUS: status, PREVIOUS: JSON.stringify({ [job.name]: cancelled }) },
  );
  for (const status of ['403', '429', '500']) expect(runQuery(status).status).toBe(1);
  expect(jobs['verify-release'].outputs).toEqual({
    verified: '${{ github.run_id }}/${{ github.sha }}',
    assets: '${{ steps.verify.outputs.assets }}',
  });
  expect(jobs['publish-r2'].steps.find(step => step.name === 'Download release assets')?.env?.VERIFIED)
    .toBe('${{ needs.verify-release.outputs.verified }}');
});
