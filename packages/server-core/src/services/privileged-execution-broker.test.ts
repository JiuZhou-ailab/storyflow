import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrivilegedExecutionBroker } from './privileged-execution-broker'
import type { Logger } from '../runtime/platform'

function createSilentLogger(): Logger {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  }
}

async function flushAuditWrites(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25))
}

describe('PrivilegedExecutionBroker', () => {
  let tempDir: string
  let auditLogPath: string
  let broker: PrivilegedExecutionBroker

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'storyflow-privileged-broker-'))
    auditLogPath = join(tempDir, 'privileged-actions.jsonl')
    broker = new PrivilegedExecutionBroker(createSilentLogger(), { auditLogPath })
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('approves allowlisted single brew cask and installer commands', async () => {
    const allowlistedCommands = [
      'brew install --cask docker',
      'brew install --cask --force --no-quarantine visual-studio-code',
      'brew upgrade --cask --greedy google-chrome',
      'installer -pkg /tmp/MyApp.pkg -target /',
      'installer -verboseR -pkg "/Users/alice/Downloads/My App (1.0).pkg" -target /',
      "installer -pkg '/Users/alice/Downloads/My App.pkg' -target /",
    ]

    for (let i = 0; i < allowlistedCommands.length; i++) {
      const command = allowlistedCommands[i]!
      const requestId = `req-allow-${i}`
      const created = broker.createRequest({
        requestId,
        sessionId: 'session-1',
        command,
      })

      const resolved = broker.resolveApproval(requestId, true, {
        expectedCommandHash: created.commandHash,
      })

      expect(resolved.ok).toBe(true)
      expect(resolved.request?.command).toBe(command)
      expect(resolved.request?.commandHash).toBe(created.commandHash)
    }

    await flushAuditWrites()
    const lines = readFileSync(auditLogPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    const approvedEvents = lines.filter((entry) => entry.event === 'privileged_request_approved')
    expect(approvedEvents).toHaveLength(allowlistedCommands.length)
  })

  it('blocks multi-command chaining, shell metacharacters, and non-allowlisted commands', async () => {
    const blockedCommands = [
      'brew install --cask docker; id',
      'brew install --cask docker && whoami',
      'brew install --cask docker || whoami',
      'brew install --cask docker | cat',
      'brew install --cask docker\nid',
      'brew install --cask $(id)',
      'brew install --cask `id`',
      "brew install --cask foo'; id; '",
      'brew install --cask docker firefox',
      'brew install --cask --debug docker',
      'brew install --cask /tmp/evil.rb',
      'brew install docker',
      'installer -pkg /tmp/app.pkg -target /; id',
      'installer -pkg /tmp/app.pkg -target / && whoami',
      'installer -pkg "/tmp/$(id).pkg" -target /',
      'installer -pkg /tmp/app.pkg -target / -allowUntrusted',
      'installer -pkg /tmp/app.pkg -target / -file /tmp/override.plist',
      'installer -pkg /tmp/../etc/evil.pkg -target /',
      'installer -pkg /tmp/script.sh -target /',
      'installer -pkg /tmp/app.pkg -target /Volumes/Other',
      'sudo installer -pkg /tmp/app.pkg -target /',
    ]

    for (let i = 0; i < blockedCommands.length; i++) {
      const command = blockedCommands[i]!
      const requestId = `req-block-${i}`
      const created = broker.createRequest({
        requestId,
        sessionId: 'session-1',
        command,
      })

      const resolved = broker.resolveApproval(requestId, true, {
        expectedCommandHash: created.commandHash,
      })

      expect(resolved.ok).toBe(false)
      expect(resolved.reason).toContain('Privileged execution policy')
    }

    await flushAuditWrites()
    const lines = readFileSync(auditLogPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    const blockedEvents = lines.filter((entry) => entry.event === 'privileged_request_blocked_by_policy')
    expect(blockedEvents).toHaveLength(blockedCommands.length)
  })

  it('rejects unknown requests, hash mismatches, expired approvals, and replays', () => {
    expect(broker.resolveApproval('missing-id', true).ok).toBe(false)

    const mismatchReq = broker.createRequest({
      requestId: 'req-mismatch',
      sessionId: 'session-1',
      command: 'brew install --cask docker',
    })
    const mismatchResult = broker.resolveApproval('req-mismatch', true, {
      expectedCommandHash: '0'.repeat(64),
    })
    expect(mismatchResult.ok).toBe(false)
    expect(mismatchResult.reason).toContain('hash mismatch')
    // Request was consumed on first resolve attempt
    expect(broker.resolveApproval('req-mismatch', true, { expectedCommandHash: mismatchReq.commandHash }).ok).toBe(false)

    const expiredReq = broker.createRequest({
      requestId: 'req-expired',
      sessionId: 'session-1',
      command: 'brew install --cask docker',
      approvalTtlSeconds: -1,
    })
    const expiredResult = broker.resolveApproval('req-expired', true, {
      expectedCommandHash: expiredReq.commandHash,
    })
    expect(expiredResult.ok).toBe(false)
    expect(expiredResult.reason).toContain('expired')

    const deniedReq = broker.createRequest({
      requestId: 'req-denied',
      sessionId: 'session-1',
      command: 'brew install --cask docker',
    })
    const deniedResult = broker.resolveApproval('req-denied', false, {
      expectedCommandHash: deniedReq.commandHash,
    })
    expect(deniedResult.ok).toBe(true)
    expect(deniedResult.request?.requestId).toBe('req-denied')
    // Replay is rejected
    expect(broker.resolveApproval('req-denied', true).ok).toBe(false)
  })
})
