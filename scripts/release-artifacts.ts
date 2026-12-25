// input: Checked-out release SHA, immutable tag, GitHub assets and per-platform receipts
// output: Missing build targets or a verified set of downloaded release files
// pos: Shared boundary between draft creation, native builds and publication

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, createReadStream, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { releaseAssetFiles as assets, normalizeReleaseVersion } from '../packages/shared/src/release-assets'

export const targets = {
  arm64: [assets.macArm64Dmg, assets.macArm64Zip, `${assets.macArm64Zip}.blockmap`, 'latest-mac-arm64.yml'],
  intel: [assets.macX64Dmg, assets.macX64Zip, `${assets.macX64Zip}.blockmap`, 'latest-mac-x64.yml'],
  windows: [assets.windowsX64Exe, `${assets.windowsX64Exe}.blockmap`, assets.windowsManifest],
}
type Target = keyof typeof targets
type Receipt = { tag: string, sha: string, target: Target, files: Record<string, string> }
const platforms = Object.keys(targets) as Target[]
const receiptName = (target: Target) => `verified-${target}.json`

export function reusable(target: Target, tag: string, sha: string, receipt: Receipt | undefined,
  digests: Map<string, string>): boolean {
  if (!receipt) return false
  if (receipt.tag !== tag || receipt.sha !== sha || receipt.target !== target) {
    throw new Error(`Foreign release receipt for ${target}`)
  }
  return targets[target].every(name => /^sha256:[a-f0-9]{64}$/.test(receipt.files[name] ?? '')
    && receipt.files[name] === digests.get(name))
}

export async function digest(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return 'sha256:' + hash.digest('hex')
}

const gh = (...args: string[]) => execFileSync('gh', ['release', ...args], { encoding: 'utf8' })
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()

async function main() {
  const [command, platform] = process.argv.slice(2)
  const { RELEASE_TAG: tag, GITHUB_SHA: sha } = process.env
  if (!tag || tag !== 'v' + normalizeReleaseVersion(tag) || !sha || git('rev-parse', 'HEAD') !== sha) {
    throw new Error('Invalid release tag or checkout SHA')
  }

  if (command === 'upload') {
    const target = platforms.find(key => key === platform)
    if (!target) throw new Error('Unknown target')
    const dir = 'apps/electron/release'
    const files: Record<string, string> = {}
    for (const name of targets[target]) files[name] = await digest(join(dir, name))
    // Commit the receipt only after every package gate and upload succeeded.
    gh('upload', tag, ...targets[target].map(name => join(dir, name)), '--clobber')
    const receipt = join(dir, receiptName(target))
    writeFileSync(receipt, JSON.stringify({ tag, sha, target, files }))
    gh('upload', tag, receipt, '--clobber')
    return
  }

  // An initial dispatch can have a draft but no tag until publication.
  const ref = 'refs/tags/' + tag
  const remote = git('ls-remote', '--tags', 'origin', ref, ref + '^{}')
  if (remote) {
    const refs = new Map(remote.split('\n').map(line => {
      const [oid, name] = line.split('\t')
      return [name, oid] as const
    }))
    if ((refs.get(ref + '^{}') ?? refs.get(ref)) !== sha) throw new Error('Release tag SHA mismatch')
  } else if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch') {
    throw new Error('Release tag missing')
  }
  if (command === 'check-tag') return

  const release = JSON.parse(gh('view', tag, '--json', 'tagName,isDraft,targetCommitish,assets'))
  if (release.tagName !== tag || (release.isDraft ? release.targetCommitish !== sha : !remote)) {
    throw new Error('Unexpected release target')
  }
  if (command === 'plan' && !release.isDraft) {
    throw new Error('Already published. Retry only the failed publication job.')
  }
  const digests = new Map<string, string>()
  for (const asset of release.assets) digests.set(asset.name, asset.digest)
  const dir = '.release-assets'
  if (command === 'verify') {
    for (const name of readdirSync(dir)) {
      if (/^Storyflow-/.test(name) && !platforms.some(key => targets[key].includes(name))) {
        throw new Error(`Unexpected package: ${name}`)
      }
    }
  } else if (command !== 'plan') throw new Error('Unknown command')

  for (const target of platforms) {
    const name = receiptName(target)
    let receipt: Receipt | undefined
    if (command === 'verify') {
      receipt = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      for (const file of targets[target]) {
        if (await digest(join(dir, file)) !== digests.get(file)) throw new Error(`SHA256 mismatch: ${file}`)
      }
    } else if (digests.has(name)) {
      receipt = JSON.parse(gh('download', tag, '--pattern', name, '--output', '-'))
    }
    const ready = reusable(target, tag, sha, receipt, digests)
    console.log(target, ready ? 'verified' : 'missing or invalid')
    if (command === 'verify' && !ready) throw new Error(`Unverified target: ${target}`)
    if (command === 'plan') {
      const profile = process.env.RELEASE_PROFILE
      if (!ready && (profile === 'windows-hotfix' && target !== 'windows'
        || profile === 'macos-hotfix' && target === 'windows')) {
        throw new Error(`Missing ${target} outside ${profile}. Resume with full.`)
      }
      appendFileSync(process.env.GITHUB_OUTPUT!, `${target}=${!ready}\n`)
    }
  }
}

if (import.meta.main) await main()
