import { jsonSchema, type Tool } from 'ai'
import { describe, expect, it } from 'vitest'

import type { ToolEntry } from '../../types'
import { shouldDefer } from '../shouldDefer'

function makeEntry(overrides: Partial<ToolEntry> & Pick<ToolEntry, 'name' | 'defer'>): ToolEntry {
  return {
    namespace: 'test',
    description: `${overrides.name} description`,
    tool: { description: 'tool desc', inputSchema: undefined } as unknown as Tool,
    ...overrides
  }
}

describe('shouldDefer', () => {
  it('returns empty deferred set when no entries have defer policy', async () => {
    const result = await shouldDefer([makeEntry({ name: 'web_search', defer: 'never' })], 32_000)
    expect(result.deferredNames.size).toBe(0)
  })

  it('always-deferred entries are deferred regardless of token cost', async () => {
    const result = await shouldDefer([makeEntry({ name: 'experimental', defer: 'always' })], 32_000)
    expect([...result.deferredNames]).toEqual(['experimental'])
  })

  it('honors explicit always and never policies in a mixed pool', async () => {
    const result = await shouldDefer(
      [
        makeEntry({ name: 'web_search', defer: 'never' }),
        makeEntry({ name: 'kb_search', defer: 'never' }),
        makeEntry({ name: 'experimental', defer: 'always' }),
        makeEntry({ name: 'mcp__a__t', defer: 'auto' }),
        makeEntry({ name: 'mcp__b__t', defer: 'auto' })
      ],
      32_000
    )
    expect(result.deferredNames.has('web_search')).toBe(false)
    expect(result.deferredNames.has('kb_search')).toBe(false)
    expect(result.deferredNames.has('experimental')).toBe(true)
  })

  it('forceDeferAuto defers a tiny auto pool that the default gates would inline', async () => {
    const entries = [makeEntry({ name: 'web_search', defer: 'never' }), makeEntry({ name: 'mcp__a__t', defer: 'auto' })]
    const def = await shouldDefer(entries, 32_000)
    expect(def.deferredNames.size).toBe(0)

    const forced = await shouldDefer(entries, 32_000, { forceDeferAuto: true })
    expect([...forced.deferredNames]).toEqual(['mcp__a__t'])
  })

  it('forceDeferAuto never defers never entries (approval-gated tools stay inline)', async () => {
    const entries = [makeEntry({ name: 'web_search', defer: 'never' })]
    const forced = await shouldDefer(entries, 32_000, { forceDeferAuto: true })
    expect(forced.deferredNames.size).toBe(0)
  })

  it('forceDeferAuto does not force-defer generate_image (its direct part carries preview/export)', async () => {
    const entries = [
      makeEntry({ name: 'generate_image', defer: 'auto' }),
      makeEntry({ name: 'mcp__a__t', defer: 'auto' })
    ]
    const forced = await shouldDefer(entries, 32_000, { forceDeferAuto: true })
    expect([...forced.deferredNames]).toEqual(['mcp__a__t'])
  })

  it('never defers direct-presentation tools, even when always/auto-deferred by policy', async () => {
    const always = await shouldDefer(
      [
        makeEntry({ name: 'generate_image', defer: 'always' }),
        makeEntry({ name: 'render_ui', defer: 'always' }),
        makeEntry({ name: 'experimental', defer: 'always' })
      ],
      32_000
    )
    expect([...always.deferredNames]).toEqual(['experimental'])

    // Threshold path (no Code Mode): a large auto pool defers, but the
    // direct-presentation entry stays inline.
    const bigTool = {
      description: 'x'.repeat(4000),
      inputSchema: jsonSchema({ type: 'object', properties: { q: { type: 'string' } } })
    } as unknown as Tool
    const entries = [
      makeEntry({ name: 'generate_image', defer: 'auto', tool: bigTool }),
      ...Array.from({ length: 5 }, (_, i) => makeEntry({ name: `mcp__a__t${i}`, defer: 'auto', tool: bigTool }))
    ]
    const threshold = await shouldDefer(entries, 32_000)
    expect(threshold.deferredNames.has('generate_image')).toBe(false)
    expect(threshold.deferredNames.size).toBe(5)
  })
})
