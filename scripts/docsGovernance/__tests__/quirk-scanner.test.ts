import { describe, expect, it } from 'vitest'

import { scanQuirksInSource } from '../quirk-scanner'

describe('quirk-scanner', () => {
  it('extracts valid <= 6-line @quirk JSDoc blocks and ignores @quirk inside string or template literals', () => {
    const src = `
const doc = \`/**
 * @quirk fake-in-template: ignored \${1 + 2}
 * @why template literal
 * @revisit never
 */\`;

/**
 * @quirk macos-dock-cooldown: Dock click within 200ms bounces visibility
 * @why Electron hide() settles asynchronously on macOS spaces
 * @revisit Electron >= 47 fixes space hide settle ordering
 */
export function guardDock(): void {
  const text = '/** @quirk fake-in-string */'
  void doc
  void text
}
`
    const result = scanQuirksInSource('src/main/window.ts', src)
    expect(result.errors).toEqual([])
    expect(result.quirks).toHaveLength(1)
    expect(result.quirks[0]).toMatchObject({
      file: 'src/main/window.ts',
      lineCount: 5,
      quirk: 'macos-dock-cooldown: Dock click within 200ms bounces visibility',
      why: 'Electron hide() settles asynchronously on macOS spaces',
      revisit: 'Electron >= 47 fixes space hide settle ordering'
    })
  })

  it('rejects @quirk blocks exceeding 6 lines or missing @why/@revisit tags', () => {
    const src = `
/**
 * @quirk too-long: line 1
 * extra narration line
 * another narration line
 * @why root cause
 * @revisit someday
 */
export const a = 1

/**
 * @quirk missing-tags: only quirk tag present
 */
export const b = 2
`
    const result = scanQuirksInSource('src/main/bad.ts', src)
    expect(result.quirks).toHaveLength(0)
    expect(result.errors).toHaveLength(2)
    expect(result.errors[0]?.message).toContain('exceeds 6-line cap')
    expect(result.errors[1]?.message).toContain('missing non-empty @why')
    expect(result.errors[1]?.message).toContain('missing non-empty @revisit')
  })
})
