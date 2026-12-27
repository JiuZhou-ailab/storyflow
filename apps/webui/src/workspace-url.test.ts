import { describe, expect, it } from 'bun:test'
import { workspaceUrl } from './workspace-url'

describe('workspaceUrl', () => {
  it('keeps the requested workspace when returning from login', () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { search: '?workspace=workspace-42&next=https%3A%2F%2Fevil.example' } },
    })

    expect(workspaceUrl('/')).toBe('/?workspace=workspace-42')
    expect(workspaceUrl('/login')).toBe('/login?workspace=workspace-42')
  })

  it('does not create an external redirect when workspace is absent', () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { search: '' } },
    })

    expect(workspaceUrl('/')).toBe('/')
  })
})
