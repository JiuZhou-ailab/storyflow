// input: Release workflow and managed model canary definitions
// output: Regression coverage for the model generation split
// pos: Focused checks for the release changes in issue #599

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import yaml from 'js-yaml'

type Job = {
  steps?: { name?: string, run?: string }[]
  with?: Record<string, boolean>
}
function jobs(file: string) {
  const source = readFileSync(join(import.meta.dir, '../../.github/workflows', file + '.yml'), 'utf8')
  return (yaml.load(source) as { jobs: Record<string, Job> }).jobs
}

const release = jobs('release')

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
