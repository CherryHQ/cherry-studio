import { readFileSync } from 'node:fs'

import postcss, { type AtRule, type Declaration, type Rule } from 'postcss'
import { describe, expect, it } from 'vitest'

const animationStyles = readFileSync('src/renderer/assets/styles/animation.css', 'utf8')

function findRule(selector: string): Rule | undefined {
  let match: Rule | undefined
  postcss.parse(animationStyles).walkRules((rule) => {
    if (rule.parent?.type === 'root' && rule.selectors.includes(selector)) {
      match = rule
    }
  })
  return match
}

function ruleDecls(rule: Rule | undefined): Record<string, string> {
  if (!rule) return {}
  return Object.fromEntries(
    rule.nodes.filter((node): node is Declaration => node.type === 'decl').map((decl) => [decl.prop, decl.value])
  )
}

describe('shimmer animation styles', () => {
  it('uses only compositor-friendly properties for all shimmer keyframes', () => {
    const shimmerKeyframes: AtRule[] = []
    postcss.parse(animationStyles).walkAtRules('keyframes', (atRule) => {
      if (atRule.params.startsWith('animation-shimmer')) {
        shimmerKeyframes.push(atRule)
      }
    })

    expect(shimmerKeyframes.length).toBeGreaterThan(0)
    for (const keyframes of shimmerKeyframes) {
      const animatedProps = new Set<string>()
      keyframes.walkDecls((decl) => {
        if (decl.prop !== 'animation-timing-function') {
          animatedProps.add(decl.prop)
        }
      })
      expect(animatedProps.has('background-position')).toBe(false)
      expect(animatedProps.has('background-position-x')).toBe(false)
      for (const prop of animatedProps) {
        expect(['transform', 'opacity']).toContain(prop)
      }
    }
  })

  it('caps shimmer cadence with steps() and gates playback on visibility CSS variables', () => {
    const composited = ruleDecls(findRule('.animation-shimmer-composited'))
    const focus = ruleDecls(findRule('.animation-shimmer-focus'))
    const counter = ruleDecls(findRule('.animation-shimmer-counter'))

    expect(composited.contain).toBe('paint')
    expect(focus.animation).toMatch(/steps\(\d+\)/)
    expect(counter.animation).toMatch(/steps\(\d+\)/)
    expect(focus['animation-play-state']).toBe('var(--visible-animation-state, paused)')
    expect(counter['animation-play-state']).toBe('var(--visible-animation-state, paused)')
    expect(focus['will-change']).toBe('var(--visible-animation-will-change, auto)')
    expect(counter['will-change']).toBe('var(--visible-animation-will-change, auto)')
  })
})
