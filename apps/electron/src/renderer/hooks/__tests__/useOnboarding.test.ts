// input: Pure custom-connection setup helpers and representative credentials
// output: Regression coverage for slugs, payload mapping, and credential normalization
// pos: Unit tests for the renderer connection setup state machine

import { describe, it, expect } from 'bun:test'
import {
  resolveSlugForMethod,
  apiSetupMethodToConnectionSetup,
  BASE_SLUG_FOR_METHOD,
  normalizeCredentialForSetup,
  isCurrentOnboardingAttempt,
} from '../useOnboarding'
import type { CredentialSetupMethod } from '@/components/onboarding'

// ============================================================
// resolveSlugForMethod
// ============================================================

describe('resolveSlugForMethod', () => {
  it('returns the base slug when it is available', () => {
    const slug = resolveSlugForMethod('anthropic_api_key', null, new Set())
    expect(slug).toBe('anthropic-api')
  })

  it('reuses editingSlug when editing an existing connection', () => {
    const slug = resolveSlugForMethod('anthropic_api_key', 'my-custom-slug', new Set(['anthropic-api']))
    expect(slug).toBe('my-custom-slug')
  })

  it('appends -2 when base slug is taken', () => {
    const slug = resolveSlugForMethod('anthropic_api_key', null, new Set(['anthropic-api']))
    expect(slug).toBe('anthropic-api-2')
  })

  it('appends -3 when both base and -2 are taken', () => {
    const slug = resolveSlugForMethod('anthropic_api_key', null, new Set(['anthropic-api', 'anthropic-api-2']))
    expect(slug).toBe('anthropic-api-3')
  })

  it('works for all setup methods', () => {
    const methods: CredentialSetupMethod[] = [
      'anthropic_api_key', 'claude_oauth',
      'pi_copilot_oauth', 'pi_api_key',
    ]
    for (const method of methods) {
      const slug = resolveSlugForMethod(method, null, new Set())
      expect(slug).toBe(BASE_SLUG_FOR_METHOD[method])
    }
  })
})

// ============================================================
// apiSetupMethodToConnectionSetup
// ============================================================

describe('apiSetupMethodToConnectionSetup', () => {
  it('anthropic_api_key includes credential, baseUrl, defaultModel, models', () => {
    const setup = apiSetupMethodToConnectionSetup(
      'anthropic_api_key',
      { credential: 'sk-ant-test', baseUrl: 'https://custom.api', connectionDefaultModel: 'claude-sonnet-4-6', models: ['model-a'] },
      null,
      new Set(),
    )
    expect(setup.slug).toBe('anthropic-api')
    expect(setup.credential).toBe('sk-ant-test')
    expect(setup.baseUrl).toBe('https://custom.api')
    expect(setup.defaultModel).toBe('claude-sonnet-4-6')
    expect(setup.models).toEqual(['model-a'])
  })

  it.each([
    ['claude_oauth', 'claude-max'],
    ['pi_copilot_oauth', 'github-copilot'],
  ] as const)('%s persists metadata without forwarding OAuth credentials', (method, expectedSlug) => {
    const setup = apiSetupMethodToConnectionSetup(
      method,
      { credential: 'oauth-token-123' },
      null,
      new Set(),
    )
    expect(setup.slug).toBe(expectedSlug)
    expect(setup.credential).toBeUndefined()
    expect(setup.baseUrl).toBeUndefined()
  })

  it('pi_copilot_oauth maps to github-copilot slug', () => {
    const setup = apiSetupMethodToConnectionSetup('pi_copilot_oauth', {}, null, new Set())
    expect(setup.slug).toBe('github-copilot')
  })

  it('pi_api_key includes piAuthProvider and modelSelectionMode', () => {
    const setup = apiSetupMethodToConnectionSetup(
      'pi_api_key',
      {
        credential: 'sk-pi',
        piAuthProvider: 'anthropic',
        modelSelectionMode: 'userDefined3Tier',
      },
      null,
      new Set(),
    )
    expect(setup.slug).toBe('pi-api-key')
    expect(setup.credential).toBe('sk-pi')
    expect(setup.piAuthProvider).toBe('anthropic')
    expect(setup.modelSelectionMode).toBe('userDefined3Tier')
  })

  it('uses editingSlug when editing', () => {
    const setup = apiSetupMethodToConnectionSetup(
      'anthropic_api_key',
      { credential: 'sk-ant' },
      'existing-connection',
      new Set(['anthropic-api']),
    )
    expect(setup.slug).toBe('existing-connection')
  })

  it('omits masked credential placeholders from connection setup', () => {
    const setup = apiSetupMethodToConnectionSetup(
      'anthropic_api_key',
      { credential: 'sk-ant-••••••••abcd' },
      'existing-connection',
      new Set(['anthropic-api']),
    )

    expect(setup.credential).toBeUndefined()
  })

  it('generates unique slug when base is taken', () => {
    const setup = apiSetupMethodToConnectionSetup(
      'claude_oauth',
      {},
      null,
      new Set(['claude-max']),
    )
    expect(setup.slug).toBe('claude-max-2')
  })
})

describe('normalizeCredentialForSetup', () => {
  it('returns undefined for masked API key placeholders', () => {
    expect(normalizeCredentialForSetup('sk-ant-••••••••abcd')).toBeUndefined()
    expect(normalizeCredentialForSetup('sk-ant-...abcd')).toBeUndefined()
    expect(normalizeCredentialForSetup('••••••••')).toBeUndefined()
  })

  it('preserves real credential values', () => {
    expect(normalizeCredentialForSetup(' sk-ant-real-key ')).toBe('sk-ant-real-key')
  })
})

describe('OAuth cancellation attempt gates', () => {
  it('rejects a completion after reset or cancellation', () => {
    expect(isCurrentOnboardingAttempt(7, 8)).toBe(false)
    expect(isCurrentOnboardingAttempt(null, 7)).toBe(false)
  })

  it('accepts only the still-active OAuth attempt', () => {
    expect(isCurrentOnboardingAttempt(7, 7)).toBe(true)
  })
})

// ============================================================
// Reauth slug regression tests
// ============================================================

describe('reauth slug resolution', () => {
  it('slug override wins over null editingSlug (stale closure scenario)', () => {
    // Simulates the reauth bug: editingSlug is null (stale closure),
    // but connectionSlugOverride provides the correct slug.
    const existingSlugs = new Set(['claude-max'])

    // Without override: generates -2 (the bug)
    const wrongSlug = resolveSlugForMethod('claude_oauth', null, existingSlugs)
    expect(wrongSlug).toBe('claude-max-2')

    // With override: reuses existing slug (the fix)
    const correctSlug = resolveSlugForMethod('claude_oauth', 'claude-max', existingSlugs)
    expect(correctSlug).toBe('claude-max')
  })

  it('apiSetupMethodToConnectionSetup uses override slug for reauth', () => {
    const existingSlugs = new Set(['claude-max'])
    const setup = apiSetupMethodToConnectionSetup(
      'claude_oauth',
      {},
      'claude-max',  // override slug (reauth)
      existingSlugs,
    )
    expect(setup.slug).toBe('claude-max')
  })

  it('new connection flow still generates unique slugs when base is taken', () => {
    const existingSlugs = new Set(['claude-max'])
    const setup = apiSetupMethodToConnectionSetup(
      'claude_oauth',
      {},
      null,  // no editing slug (new connection)
      existingSlugs,
    )
    expect(setup.slug).toBe('claude-max-2')
  })

  it('copilot reauth uses override slug', () => {
    const existingSlugs = new Set(['github-copilot'])
    const slug = resolveSlugForMethod('pi_copilot_oauth', 'github-copilot', existingSlugs)
    expect(slug).toBe('github-copilot')
  })
})
