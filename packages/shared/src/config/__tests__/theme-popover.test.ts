// input: Theme overrides with and without popover colors
// output: Which popover variables themeToCSS emits
// pos: Guards the stylesheet's raised popover default against being overwritten by a flat background

import { expect, test } from 'bun:test'
import { themeToCSS } from '../theme.ts'

test('leaves popover colors to the stylesheet when a theme does not define them', () => {
  const css = themeToCSS({ background: '#112233' })
  expect(css).toContain('--background: #112233;')
  expect(css).not.toContain('--popover')
})

test('emits popover colors a theme defines, solid falling back to popover', () => {
  const css = themeToCSS({ background: '#112233', popover: '#223344' })
  expect(css).toContain('--popover: #223344;')
  expect(css).toContain('--popover-solid: #223344;')
  expect(themeToCSS({ popover: '#223344', popoverSolid: '#334455' })).toContain('--popover-solid: #334455;')
})
