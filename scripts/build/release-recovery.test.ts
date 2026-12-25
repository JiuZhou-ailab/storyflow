// input: Release jobs, arm64 probe and per-platform SHA256 receipts
// output: Recovery decisions for preflight, model timeouts and partial drafts
// pos: Regression tests for release orchestration without dispatch or credentials

import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { digest as fileDigest, reusable, targets } from '../release-artifacts'

type Job = {
  if: string
  steps: { name: string, run: string }[]
  with: Record<string, boolean>
}
function jobs(file: string) {
  const source = readFileSync(join(import.meta.dir, '../../.github/workflows', file + '.yml'), 'utf8')
  return (yaml.load(source) as { jobs: Record<string, Job> }).jobs
}
const release = jobs('release')
test('arm64 probe reports failure unless native runner checks succeeded', () => {
  const probe = jobs('probe-arm64')
  expect(probe.probe!.steps[0]!.run).toContain('test "$(uname -m)" = arm64')
  expect(probe.result!.if).toBe('always()')
  for (const result of ['success', 'cancelled', 'failure', 'skipped']) {
    const script = probe.result!.steps[0]!.run.replaceAll('${{ needs.probe.result }}', result)
    const run = spawnSync('bash', ['-c', script], { env: { GITHUB_STEP_SUMMARY: '/dev/null' } })
    expect(run.status).toBe(result === 'success' ? 0 : 1)
  }
})

test('a generation timeout fails the standalone canary and is never called on release', () => {
  const script = jobs('deploy-managed-auth').deploy!.steps.find(s => s.name === 'Verify managed auth integration')!.run
  const start = script.indexOf('if [[ "${{ inputs.verify_model_generation }}')
  const end = script.indexOf('tool-token-response.json')
  expect(script).toContain('VERIFY_MODEL_GENERATION="${{ inputs.verify_model_generation }}"')
  expect(start).toBeGreaterThan(script.indexOf('verify-managed-model-catalog.ts'))
  expect(end).toBeGreaterThan(start)
  const guard = script.slice(start, script.lastIndexOf('status=', end))
  expect(guard).toContain(':generateContent')
  expect(script.slice(end)).toContain('web:search')
  const run = (enabled: boolean) => spawnSync('bash', ['-c',
    'set -e; curl() { exit 28; }; ' + guard.replace('${{ inputs.verify_model_generation }}', String(enabled)),
  ]).status
  expect(run(release['verify-managed-auth']!.with.verify_model_generation!)).toBe(0)
  const canary = jobs('model-canary').generate!
  expect(canary.with.deploy).toBe(false)
  expect(run(canary.with.verify_model_generation!)).toBe(28)
})

const sha = '1'.repeat(40)
const tag = 'v1.2.3'
const digest = 'sha256:' + 'a'.repeat(64)
const platforms = Object.keys(targets) as (keyof typeof targets)[]
function receipt(target: keyof typeof targets) {
  return { tag, sha, target, files: Object.fromEntries(targets[target].map(name => [name, digest])) }
}

test('only the platform with a missing or damaged file needs a build', () => {
  const assets = new Map(Object.values(targets).flat().map(name => [name, digest]))
  const missing = () => platforms.filter(key => !reusable(key, tag, sha, receipt(key), assets))
  expect(missing()).toEqual([])
  assets.delete('Storyflow-x64.exe')
  expect(missing()).toEqual(['windows'])
  assets.set('Storyflow-x64.exe', digest)
  assets.set('latest-mac-arm64.yml', 'sha256:' + 'b'.repeat(64))
  expect(missing()).toEqual(['arm64'])
  expect(reusable('intel', tag, sha, undefined, assets)).toBe(false)
})

test('foreign tag, commit or platform blocks reuse even with matching file digests', () => {
  const proof = receipt('intel')
  const assets = new Map(Object.entries(proof.files))
  expect(() => reusable('intel', tag, '2'.repeat(40), proof, assets)).toThrow('Foreign')
  expect(() => reusable('intel', 'v1.2.4', sha, proof, assets)).toThrow('Foreign')
  expect(() => reusable('arm64', tag, sha, proof, assets)).toThrow('Foreign')
})

test('recomputes the digest from downloaded bytes in GitHub asset format', async () => {
  const file = join(import.meta.dir, '../../.github/workflows/release.yml')
  const expected = createHash('sha256').update(readFileSync(file)).digest('hex')
  expect(await fileDigest(file)).toBe('sha256:' + expected)
})
