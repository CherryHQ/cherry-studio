import { globSync, readFileSync } from 'node:fs'
import path from 'node:path'

import postcss, { type AtRule, type Declaration, type Node, type Rule } from 'postcss'
import { describe, expect, it } from 'vitest'

const COMPOSITOR_ONLY_PROPS = new Set(['transform', 'opacity', 'animation-timing-function'])
const NON_KEYFRAME_ANIMATION_KEYWORDS = new Set([
  'none',
  'infinite',
  'alternate',
  'alternate-reverse',
  'normal',
  'reverse',
  'forwards',
  'backwards',
  'both',
  'running',
  'paused',
  'linear',
  'ease',
  'ease-in',
  'ease-out',
  'ease-in-out',
  'step-start',
  'step-end'
])

// Active progress spinners are intentionally exempt from decorative reduced-motion disabling.
const REDUCED_MOTION_EXEMPT_SELECTORS = new Set(['.animation-rotate', '.loader'])

interface CssSource {
  file: string
  content: string
}

interface CompositorViolation {
  file: string
  kind: 'non-composited-infinite-keyframe' | 'missing-reduced-motion'
  detail: string
}

function isInsideReducedMotionMedia(node: Node): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (
      current.type === 'atrule' &&
      (current as AtRule).name.toLowerCase() === 'media' &&
      /prefers-reduced-motion\s*:\s*reduce/i.test((current as AtRule).params)
    ) {
      return true
    }
  }
  return false
}

function extractAnimationNamesFromShorthand(value: string): string[] {
  const names: string[] = []
  for (const segment of value.split(',')) {
    const cleaned = segment
      .replace(/cubic-bezier\([^)]*\)/gi, ' ')
      .replace(/steps\([^)]*\)/gi, ' ')
      .trim()
    for (const token of cleaned.split(/\s+/)) {
      if (!token) continue
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:m?s)?$/i.test(token)) continue
      if (NON_KEYFRAME_ANIMATION_KEYWORDS.has(token.toLowerCase())) continue
      names.push(token)
    }
  }
  return names
}

function collectRuleDeclarations(rule: Rule): Declaration[] {
  return rule.nodes.filter((node): node is Declaration => node.type === 'decl')
}

function isInfiniteRule(decls: Declaration[]): { infinite: boolean; keyframeNames: string[] } {
  let infinite = false
  const keyframeNames: string[] = []

  for (const decl of decls) {
    const prop = decl.prop.toLowerCase()
    if (prop === 'animation') {
      if (/\binfinite\b/i.test(decl.value)) {
        infinite = true
        keyframeNames.push(...extractAnimationNamesFromShorthand(decl.value))
      }
    } else if (prop === 'animation-iteration-count') {
      if (/\binfinite\b/i.test(decl.value)) infinite = true
    } else if (prop === 'animation-name') {
      for (const name of decl.value.split(',')) {
        const trimmed = name.trim()
        if (trimmed && trimmed.toLowerCase() !== 'none') keyframeNames.push(trimmed)
      }
    }
  }

  return { infinite, keyframeNames }
}

/**
 * Audits CSS stylesheets to enforce two compositor contracts:
 * 1. Every `@keyframes` referenced by an `infinite` animation only animates
 *    compositor-friendly properties (`transform`, `opacity`).
 * 2. Every non-spinner selector with an `infinite` animation has a matching
 *    `@media (prefers-reduced-motion: reduce)` override.
 */
function auditCssCompositorContract(sources: CssSource[]): CompositorViolation[] {
  const keyframesByName = new Map<string, { file: string; props: Set<string> }>()
  const infiniteUsages: Array<{ file: string; selectors: string[]; keyframeNames: string[] }> = []
  const reducedMotionSelectors = new Set<string>()

  for (const source of sources) {
    const root = postcss.parse(source.content, { from: source.file })

    root.walkAtRules(/^keyframes$/i, (atRule) => {
      const props = new Set<string>()
      atRule.walkDecls((decl) => {
        props.add(decl.prop.toLowerCase())
      })
      keyframesByName.set(atRule.params.trim(), { file: source.file, props })
    })

    root.walkRules((rule) => {
      if (rule.parent?.type === 'atrule' && /^keyframes$/i.test((rule.parent as AtRule).name)) return
      const decls = collectRuleDeclarations(rule)

      if (isInsideReducedMotionMedia(rule)) {
        const disablesAnimation = decls.some(
          (decl) =>
            (decl.prop.toLowerCase() === 'animation' && /\bnone\b/i.test(decl.value)) ||
            (decl.prop.toLowerCase() === 'animation-name' && /\bnone\b/i.test(decl.value)) ||
            (decl.prop.toLowerCase() === 'animation-play-state' && /\bpaused\b/i.test(decl.value))
        )
        if (disablesAnimation) {
          for (const selector of rule.selectors) reducedMotionSelectors.add(selector.trim())
        }
        return
      }

      const { infinite, keyframeNames } = isInfiniteRule(decls)
      if (!infinite) return
      infiniteUsages.push({
        file: source.file,
        selectors: rule.selectors.map((selector) => selector.trim()),
        keyframeNames
      })
    })
  }

  const violations: CompositorViolation[] = []
  const checkedKeyframes = new Set<string>()

  for (const usage of infiniteUsages) {
    for (const keyframeName of usage.keyframeNames) {
      if (checkedKeyframes.has(keyframeName)) continue
      checkedKeyframes.add(keyframeName)
      const def = keyframesByName.get(keyframeName)
      if (!def) continue
      const disallowedProps = [...def.props].filter((prop) => !COMPOSITOR_ONLY_PROPS.has(prop))
      if (disallowedProps.length > 0) {
        violations.push({
          file: def.file,
          kind: 'non-composited-infinite-keyframe',
          detail: `@keyframes ${keyframeName} is used infinitely (${usage.file}) and animates non-composited properties: ${disallowedProps.join(', ')}`
        })
      }
    }

    for (const selector of usage.selectors) {
      if (REDUCED_MOTION_EXEMPT_SELECTORS.has(selector)) continue
      if (!reducedMotionSelectors.has(selector)) {
        violations.push({
          file: usage.file,
          kind: 'missing-reduced-motion',
          detail: `Infinite animation selector "${selector}" has no matching @media (prefers-reduced-motion: reduce) override`
        })
      }
    }
  }

  return violations
}

function loadAppCssSources(): CssSource[] {
  const files = [
    ...globSync('src/renderer/**/*.css', {
      exclude: ['src/renderer/assets/styles/vendor/**', 'src/renderer/assets/fonts/**']
    }),
    ...globSync('packages/ui/src/**/*.css')
  ]
    .map((file) => file.split(path.sep).join('/'))
    .sort()

  return files.map((file) => ({
    file,
    content: readFileSync(file, 'utf8')
  }))
}

describe('CSS compositor contract', () => {
  it('enforces compositor-only infinite keyframes and reduced-motion overrides across all app and UI CSS files', () => {
    const sources = loadAppCssSources()
    expect(sources.length).toBeGreaterThan(0)
    expect(auditCssCompositorContract(sources)).toEqual([])
  })

  it('rejects infinite keyframes that animate paint or layout properties', () => {
    const violations = auditCssCompositorContract([
      {
        file: 'synthetic/bad-shimmer.css',
        content: `
          @keyframes bad-shimmer {
            0% { background-position: 0% 50%; }
            100% { background-position: 100% 50%; }
          }
          .bad-shimmer {
            animation: bad-shimmer 2s linear infinite;
          }
          @media (prefers-reduced-motion: reduce) {
            .bad-shimmer { animation: none; }
          }
        `
      }
    ])

    expect(violations).toEqual([
      expect.objectContaining({
        file: 'synthetic/bad-shimmer.css',
        kind: 'non-composited-infinite-keyframe'
      })
    ])
  })

  it('rejects decorative infinite animations without prefers-reduced-motion coverage', () => {
    const violations = auditCssCompositorContract([
      {
        file: 'synthetic/no-reduced-motion.css',
        content: `
          @keyframes pulse-opacity {
            0%, 100% { opacity: 0.4; }
            50% { opacity: 1; }
          }
          .pulse-card {
            animation: pulse-opacity 2s ease-in-out infinite;
          }
        `
      }
    ])

    expect(violations).toEqual([
      expect.objectContaining({
        file: 'synthetic/no-reduced-motion.css',
        kind: 'missing-reduced-motion'
      })
    ])
  })
})
