import { describe, expect, it } from 'vitest'

import { KNOWLEDGE_RUNTIME_ITEMS_MAX } from '@shared/data/types/knowledge'

import { knowledgeRequestSchemas } from '../knowledge'

describe('knowledge.add_items IPC schema', () => {
  const input = knowledgeRequestSchemas['knowledge.add_items'].input
  const fileItem = (index: number) => ({
    type: 'file' as const,
    data: { source: `/docs/doc-${index}.pdf`, path: `/docs/doc-${index}.pdf` }
  })

  it('accepts a whole selection beyond the delete runtime cap in one call', () => {
    const items = Array.from({ length: KNOWLEDGE_RUNTIME_ITEMS_MAX + 1 }, (_, index) => fileItem(index))

    const result = input.safeParse({ baseId: 'base-1', items, conflictStrategy: 'detect' })

    expect(result.success).toBe(true)
    expect(result.data?.items).toHaveLength(KNOWLEDGE_RUNTIME_ITEMS_MAX + 1)
  })

  it('still rejects an empty selection', () => {
    expect(input.safeParse({ baseId: 'base-1', items: [] }).success).toBe(false)
  })
})

describe('knowledge.reindex_items IPC schema', () => {
  const input = knowledgeRequestSchemas['knowledge.reindex_items'].input
  const itemIds = Array.from({ length: KNOWLEDGE_RUNTIME_ITEMS_MAX + 1 }, (_, index) => `item-${index}`)

  it('accepts the complete selection beyond the delete limit', () => {
    const result = input.safeParse({ baseId: 'base-1', itemIds })
    expect(result.success).toBe(true)
    expect(result.data?.itemIds).toEqual(itemIds)
  })

  it('trims IDs', () => {
    expect(input.parse({ baseId: ' base-1 ', itemIds: [' item-1 '] })).toEqual({
      baseId: 'base-1',
      itemIds: ['item-1']
    })
  })

  it.each([
    { baseId: 'base-1', itemIds: [] },
    { baseId: 'base-1', itemIds: ['   '] },
    { baseId: 'base-1', itemIds: [1] },
    { baseId: '', itemIds: ['item-1'] },
    { baseId: 'base-1', itemIds: ['item-1'], extra: true }
  ])('rejects invalid input %j', (payload) => {
    expect(input.safeParse(payload).success).toBe(false)
  })

  it('keeps the delete limit', () => {
    expect(
      knowledgeRequestSchemas['knowledge.delete_items'].input.safeParse({ baseId: 'base-1', itemIds }).success
    ).toBe(false)
  })
})
