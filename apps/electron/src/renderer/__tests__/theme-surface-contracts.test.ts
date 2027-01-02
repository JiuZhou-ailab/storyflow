// input: Renderer index.css theme surface layers and ThemeContext attribute writers
// output: Contract coverage for opaque default override surface and scenic wallpaper retention
// pos: Guards #729 — painted ::before must not cover vibrancy in default mode nor erase scenic wallpaper

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'bun:test'

const rendererCss = readFileSync(new URL('../index.css', import.meta.url), 'utf8')
const themeContextSource = readFileSync(new URL('../context/ThemeContext.tsx', import.meta.url), 'utf8')

/** Parse top-level rules into selector -> declaration list, with comments stripped. */
function parseRules(css: string): Map<string, string[]> {
  const rules = new Map<string, string[]>()
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const pattern = /([^{}]+)\{([^{}]*)\}/g
  for (const match of withoutComments.matchAll(pattern)) {
    const selector = match[1].replace(/\s+/g, ' ').trim()
    const declarations = match[2]
      .split(';')
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => line.replace(/\s+/g, ' '))
    rules.set(selector, [...(rules.get(selector) ?? []), ...declarations])
  }
  return rules
}

function declaration(rules: Map<string, string[]>, selector: string, property: string): string | undefined {
  const found = rules.get(selector)?.find(line => line.startsWith(`${property}:`))
  return found?.slice(property.length + 1).trim()
}

const rules = parseRules(rendererCss)
const OVERRIDE = 'html[data-theme-override]::before'
const SCENIC_OVERRIDE = 'html[data-scenic][data-theme-override]::before'
const SCENIC = 'html[data-scenic]::before'

describe('theme surface layers', () => {
  it('paints the default override surface with the solid background token', () => {
    expect(themeContextSource).toContain("root.dataset.themeOverride = 'true'")

    const background = declaration(rules, OVERRIDE, 'background') ?? declaration(rules, OVERRIDE, 'background-color')
    expect(background).toBe('var(--background)')
    expect(background).not.toContain('color-mix')
    expect(background).not.toContain('50%')
  })

  it('keeps the scenic wallpaper when theme override is also present', () => {
    expect(themeContextSource).toContain("root.dataset.scenic = 'true'")

    // No shorthand: it would reset background-image on this higher-specificity layer.
    expect(declaration(rules, SCENIC_OVERRIDE, 'background')).toBeUndefined()
    expect(declaration(rules, SCENIC_OVERRIDE, 'background-color')).toBe('transparent')
    expect(declaration(rules, SCENIC_OVERRIDE, 'background-image')).toBe('var(--background-image)')
    expect(declaration(rules, SCENIC_OVERRIDE, 'background-size')).toBe('cover')
    expect(declaration(rules, SCENIC_OVERRIDE, 'background-position')).toBe('center')
    expect(declaration(rules, SCENIC_OVERRIDE, 'background-repeat')).toBe('no-repeat')
  })

  it('keeps the scenic base layer able to paint the wallpaper on its own', () => {
    expect(declaration(rules, SCENIC, 'background-image')).toBe('var(--background-image)')
    expect(declaration(rules, SCENIC, 'background-size')).toBe('cover')
    expect(declaration(rules, SCENIC, 'background-position')).toBe('center')
    expect(declaration(rules, SCENIC, 'background-repeat')).toBe('no-repeat')
    expect(rendererCss.indexOf(SCENIC_OVERRIDE)).toBeLessThan(rendererCss.indexOf(`${SCENIC} {`))
  })
})
