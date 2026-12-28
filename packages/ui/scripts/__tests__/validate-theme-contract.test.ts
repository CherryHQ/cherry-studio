import path from 'node:path'

import Color, { type ColorInstance } from 'color'
import postcss from 'postcss'
import { describe, expect, it } from 'vitest'

import {
  loadThemeContractSources,
  type ThemeContractSources,
  validateThemeContractSources
} from '../validate-theme-contract'

const STYLES_DIR = path.resolve(import.meta.dirname, '../../src/styles')

async function loadSources(): Promise<ThemeContractSources> {
  return loadThemeContractSources(STYLES_DIR)
}

// The palette uses OKLCH, but translucent drawer surfaces composite in sRGB.
function toSrgb(value: string) {
  const match = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)$/.exec(value)
  if (!match) throw new Error(`Expected an OKLCH color, got ${value}`)
  const [lightness, chroma, hue] = match.slice(1, 4).map(Number)
  const alpha = Number(match[4] ?? 1)
  const a = chroma * Math.cos((hue * Math.PI) / 180)
  const b = chroma * Math.sin((hue * Math.PI) / 180)
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3
  const channels = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  ].map((v) => Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)))
  return Color.rgb(channels).alpha(alpha)
}

it.each(['light', 'dark'])('keeps error text readable on %s drawer surfaces', async (mode) => {
  const { primitiveColors, statusLegacyColors, providerColors, shadcn, product } = await loadSources()
  const css = postcss.parse([primitiveColors, statusLegacyColors, providerColors, shadcn, product].join('\n'))
  const variables = new Map<string, string>()
  for (const selector of mode === 'dark' ? [':root', '.dark'] : [':root']) {
    css.walkRules(selector, (rule) => {
      rule.walkDecls((decl) => {
        variables.set(decl.prop, decl.value)
      })
    })
  }
  function color(name: string): ColorInstance {
    const value = variables.get(name)
    if (!value) throw new Error(`Missing ${name}`)
    const reference = /^var\((--[\w-]+)\)$/.exec(value)
    return reference ? color(reference[1]) : toSrgb(value)
  }

  const error = color('--error')
  const popover = color('--popover')
  const background = color('--background')
  const drawer = popover.mix(background.alpha(1), background.alpha()).round()
  expect(error.alpha()).toBe(1)
  expect(error.contrast(drawer)).toBeGreaterThanOrEqual(4.5)
  expect(error.contrast(popover)).toBeGreaterThanOrEqual(4.5)
  if (mode === 'dark') expect(error.contrast(color('--card'))).toBeGreaterThanOrEqual(4.5)
})

describe('validateThemeContractSources', () => {
  it('accepts the authored variable graph', async () => {
    const sources = await loadSources()

    expect(() => validateThemeContractSources(sources)).not.toThrow()
  })

  it('rejects cross-layer duplicate ownership', async () => {
    const sources = await loadSources()
    sources.product += '\n:root { --cs-background: hotpink; }\n'

    expect(() => validateThemeContractSources(sources)).toThrow(/--cs-background is defined twice/)
  })

  it('rejects an upward dependency from the foundation layer', async () => {
    const sources = await loadSources()
    sources.providerColors = sources.providerColors.replace(
      '--cs-primary: var(--cs-brand-500);',
      '--cs-primary: var(--background);'
    )

    expect(() => validateThemeContractSources(sources)).toThrow(/foundation --cs-primary cannot depend/)
  })

  it('rejects a product dependency from the foundation layer', async () => {
    const sources = await loadSources()
    sources.providerColors = sources.providerColors.replace(
      '--cs-primary: var(--cs-brand-500);',
      '--cs-primary: var(--success);'
    )

    expect(() => validateThemeContractSources(sources)).toThrow(/foundation --cs-primary cannot depend/)
  })

  it('rejects an unregistered runtime input', async () => {
    const sources = await loadSources()
    sources.themeInput += '\n:root {\n  --cs-theme-speculative: hotpink;\n}\n'

    expect(() => validateThemeContractSources(sources)).toThrow(/declares unregistered runtime input/)
  })

  it('rejects custom property names outside the contract convention', async () => {
    const sources = await loadSources()
    sources.product += '\n:root {\n  --sidebarWidth: 1px;\n}\n'

    expect(() => validateThemeContractSources(sources)).toThrow(
      /product\.css declares invalid custom property --sidebarWidth/
    )
  })

  it('resolves references with whitespace after var opening', async () => {
    const sources = await loadSources()
    sources.providerColors = sources.providerColors.replace(
      '--cs-primary: var(--cs-brand-500);',
      '--cs-primary: var( --cs-missing-primary);'
    )

    expect(() => validateThemeContractSources(sources)).toThrow(
      /light --cs-primary .* references undefined --cs-missing-primary/
    )
  })

  it('rejects invalid referenced custom property names', async () => {
    const sources = await loadSources()
    sources.product = sources.product.replace(
      '--highlight-foreground: var(--foreground);',
      '--highlight-foreground: var(--foregroundMuted);'
    )

    expect(() => validateThemeContractSources(sources)).toThrow(
      /product\.css references invalid custom property --foregroundMuted/
    )
  })

  it('rejects a runtime input declared by the foundation layer', async () => {
    const sources = await loadSources()
    sources.primitiveColors += '\n:root {\n  --cs-theme-speculative: hotpink;\n}\n'

    expect(() => validateThemeContractSources(sources)).toThrow(/foundation cannot declare runtime input/)
  })

  it('rejects an upper-layer dependency from a runtime input', async () => {
    const sources = await loadSources()
    sources.themeInput = sources.themeInput.replace('var(--cs-primary)', 'var(--primary)')

    expect(() => validateThemeContractSources(sources)).toThrow(/runtime input .* cannot depend on upper-layer/)
  })

  it('requires official variables to be owned by shadcn.css', async () => {
    const sources = await loadSources()
    sources.shadcn = sources.shadcn.replace('  --background: var(--cs-background);\n', '')
    sources.primitiveColors += '\n:root {\n  --background: var(--cs-background);\n}\n'

    expect(() => validateThemeContractSources(sources)).toThrow(/Shadcn contract in shadcn.css is missing/)
  })

  it('requires product variables to be owned by product.css', async () => {
    const sources = await loadSources()
    sources.product = sources.product.replace('  --chat-user: rgba(0, 0, 0, 0.045);\n', '')
    sources.primitiveColors += '\n:root {\n  --chat-user: rgba(0, 0, 0, 0.045);\n}\n'

    expect(() => validateThemeContractSources(sources)).toThrow(/product contract in product.css is missing/)
  })

  it('rejects unregistered variables in shadcn.css', async () => {
    const sources = await loadSources()
    sources.shadcn += '\n:root {\n  --success: hotpink;\n}\n'

    expect(() => validateThemeContractSources(sources)).toThrow(/declares unregistered Shadcn variable --success/)
  })

  it('rejects variable cycles in a supported mode', async () => {
    const sources = await loadSources()
    sources.product = sources.product
      .replace('--inline-code: rgba(0, 0, 0, 0.06);', '--inline-code: var(--inline-code-foreground);')
      .replace('--inline-code-foreground: rgb(218, 97, 92);', '--inline-code-foreground: var(--inline-code);')

    expect(() => validateThemeContractSources(sources)).toThrow(/light variable cycle/)
  })

  it('rejects unresolved references introduced by a dark override', async () => {
    const sources = await loadSources()
    sources.providerColors = sources.providerColors.replace(
      '--cs-background: oklch(0.209 0 0 / 0.55);',
      '--cs-background: var( --cs-missing-dark-background);'
    )

    expect(() => validateThemeContractSources(sources)).toThrow(
      /dark --cs-background .* references undefined --cs-missing-dark-background/
    )
  })

  it('rejects variable cycles introduced by dark overrides', async () => {
    const sources = await loadSources()
    sources.product = sources.product
      .replace('--code-block: #323232;', '--code-block: var(--inline-code);')
      .replace('--inline-code: #323232;', '--inline-code: var(--code-block);')

    expect(() => validateThemeContractSources(sources)).toThrow(/dark variable cycle/)
  })

  it('rejects an ambiguous semantic entry order', async () => {
    const sources = await loadSources()
    sources.contractEntry = sources.contractEntry.replace(
      "@import './shadcn.css';\n@import './product.css';",
      "@import './product.css';\n@import './shadcn.css';"
    )

    expect(() => validateThemeContractSources(sources)).toThrow(/contract.css imports must be exactly/)
  })

  it('rejects extra token imports written with url syntax', async () => {
    const sources = await loadSources()
    sources.tokensIndex += "\n@import url('./colors/escape.css');\n"

    expect(() => validateThemeContractSources(sources)).toThrow(/tokens\/index\.css imports must be exactly/)
  })
})
