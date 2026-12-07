import { expect, test } from 'bun:test'
import { getManagedModelDisplayName } from '../managed-model-display-name'

test('prefers the connected catalog label and falls back to known labels for historical entries', () => {
  expect(getManagedModelDisplayName('gpt-5.6-sol', 'GPT Sol · Sandbox')).toBe('GPT Sol · Sandbox')
  expect(getManagedModelDisplayName('gpt-5.6-sol', ' ')).toBe('GPT-5.6 Sol')
  expect(getManagedModelDisplayName('gemini-3.6-sandbox')).toBe('Gemini 3.6 Sandbox')
  expect(getManagedModelDisplayName('unlisted-model-id')).toBe('unlisted-model-id')
})
