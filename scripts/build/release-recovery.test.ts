// input: Release workflow and managed model canary definitions
// output: Regression coverage for the retained arm64 probe and model split
// pos: Focused checks for the release changes in issue #599

import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import yaml from 'js-yaml'

type Job = {
  if?: string
  steps?: { name?: string, run?: string }[]
  with?: Record<string, boolean>
}
function jobs(file: string) {
  const source = readFileSync(join(import.meta.dir, '../../.github/workflows', file + '.yml'), 'utf8')
  return (yaml.load(source) as { jobs: Record<string, Job> }).jobs
}

const release = jobs('release')

test('arm64 probe reports failure unless native runner checks succeeded', () => {
  const probe = jobs('probe-arm64')
  expect(probe.probe!.steps![0]!.run).toContain('test "$(uname -m)" = arm64')
  expect(probe.result!.if).toBe('always()')
  for (const result of ['success', 'cancelled', 'failure', 'skipped']) {
    const script = probe.result!.steps![0]!.run!.replaceAll('${{ needs.probe.result }}', result)
    const run = spawnSync('bash', ['-c', script], { env: { GITHUB_STEP_SUMMARY: '/dev/null' } })
    expect(run.status).toBe(result === 'success' ? 0 : 1)
  }
})

test('release disables generation while standalone canary enables it', () => {
  expect(release['verify-managed-auth']!.with!.verify_model_generation).toBe(false)
  const canary = jobs('model-canary').generate!
  expect(canary.with!.deploy).toBe(false)
  expect(canary.with!.verify_model_generation).toBe(true)
  const script = jobs('deploy-managed-auth').deploy!.steps!
    .find(step => step.name === 'Verify managed auth integration')!.run!
  expect(script).toContain('VERIFY_MODEL_GENERATION="${{ inputs.verify_model_generation }}"')
  expect(script).toContain('if [[ "${{ inputs.verify_model_generation }}" == true ]]')
})
