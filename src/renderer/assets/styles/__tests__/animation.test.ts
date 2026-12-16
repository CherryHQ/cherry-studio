import { readFileSync } from 'node:fs'

import Color, { type ColorInstance } from 'color'
import postcss, { type Root } from 'postcss'
import { describe, expect, it } from 'vitest'

const animation = postcss.parse(readFileSync('src/renderer/assets/styles/animation.css', 'utf8'))
const colors = postcss.parse(
  ['primitive', 'providers']
    .map((name) => readFileSync(`packages/ui/src/styles/tokens/colors/${name}.css`, 'utf8'))
    .join('\n')
)

function declarations(root: Root, selector: string, media?: string) {
  const values: Record<string, string> = {}
  root.walkRules(selector, (rule) => {
    const parent = rule.parent
    if (media ? parent?.type !== 'atrule' || parent.params !== media : parent !== root) return
    rule.walkDecls(({ prop, value }) => {
      values[prop] = value
    })
  })
  return values
}

function neutral(tokens: Record<string, string>, name: string): ColorInstance {
  const value = tokens[name]
  const alias = value.match(/^var\((--[\w-]+)\)$/)
  if (alias) return neutral(tokens, alias[1])
  // For achromatic OKLCH, each linear RGB channel is L³. Use the opaque shell surface.
  const match = value.match(/^oklch\(([\d.]+) 0 0(?: \/ [\d.]+)?\)$/)
  if (!match) throw new Error(`Expected a neutral surface or foreground, got ${value}`)
  const linear = Number(match[1]) ** 3
  const channel = Math.round(255 * (linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055))
  return Color.rgb(channel, channel, channel)
}

describe('waiting text shimmer', () => {
  const shimmer = declarations(animation, '.animation-shimmer')
  const light = declarations(colors, ':root')
  const dark = { ...light, ...declarations(colors, '.dark') }

  it.each([
    ['dark', dark],
    ['light', light]
  ] as const)('keeps the dimmest stop readable on %s surfaces', (mode, tokens) => {
    const foreground = neutral(tokens, '--cs-foreground')
    const surfaces = ['--cs-background', '--cs-sidebar', '--cs-popover'].map((name) => neutral(tokens, name))
    if (mode === 'dark') surfaces.unshift(Color.rgb(23, 23, 23))

    const end = shimmer['--animation-shimmer-end'].match(
      /^color-mix\(in srgb, var\(--foreground\) ([\d.]+)%, transparent\)$/
    )
    expect(end).toBeTruthy()
    const alpha = Number(end![1]) / 100
    for (const surface of surfaces) {
      // Reserve 8% for antialiasing on narrow strokes of the 13px label.
      const trough = surface.mix(foreground, alpha * 0.92).round()
      expect(trough.contrast(surface), `${trough.hex()} on ${surface.hex()}`).toBeGreaterThanOrEqual(4.5)
      expect(surface.mix(foreground, alpha).round().contrast(foreground)).toBeGreaterThan(1.5)
    }
  })

  it('sweeps between the two stops and uses solid text for reduced motion', () => {
    expect(shimmer['--animation-shimmer-mid']).toBe('var(--foreground)')
    expect(shimmer.background).toMatch(
      /linear-gradient\([^;]*var\(--animation-shimmer-end\).*var\(--animation-shimmer-mid\).*var\(--animation-shimmer-end\)/s
    )
    expect(shimmer.animation).toMatch(/animation-shimmer .*infinite/)
    expect(declarations(animation, '.animation-shimmer', '(prefers-reduced-motion: reduce)')).toMatchObject({
      animation: 'none',
      background: 'none',
      color: 'var(--animation-shimmer-mid)'
    })
  })
})
