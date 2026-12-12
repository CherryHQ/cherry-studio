import { describe, expect, it } from 'vitest'

import {
  CreateTopicSchema,
  DuplicateTopicSchema,
  ListTopicsQuerySchema,
  SetActiveNodeSchema,
  UpdateTopicSchema
} from '../topics'

describe('ListTopicsQuerySchema', () => {
  it('accepts non-empty exact ids and enforces the list limit', () => {
    const ids = Array.from({ length: 200 }, (_, index) => `topic-${index}`)

    expect(ListTopicsQuerySchema.parse({ ids }).ids).toEqual(ids)
    expect(ListTopicsQuerySchema.safeParse({ ids: [] }).success).toBe(false)
    expect(ListTopicsQuerySchema.safeParse({ ids: [...ids, 'overflow'] }).success).toBe(false)
  })
})

const GROUP_ID = '11111111-1111-4111-8111-111111111111'

describe('CreateTopicSchema', () => {
  it.each(['sourceNodeId'])('rejects unsupported key %s', (key) => {
    expect(() => CreateTopicSchema.parse({ [key]: 'value' })).toThrow(/unrecognized/i)
  })

  it('accepts optional groupId and rejects non-UUID groupId', () => {
    expect(CreateTopicSchema.parse({ groupId: GROUP_ID })).toEqual({ groupId: GROUP_ID })
    expect(() => CreateTopicSchema.parse({ groupId: 'not-a-uuid' })).toThrow()
  })
})

describe('UpdateTopicSchema', () => {
  // Pin state and ordering must NOT be mutable through PATCH /topics/:id —
  // pin/unpin goes through /pins endpoints; reorder goes through /:id/order.
  // Schema is strict (inherited from TopicSchema.strictObject), so disallowed
  // keys throw a ZodError; pinning that behavior so a refactor to non-strict
  // (z.object / .passthrough()) is caught.
  it.each(['sortOrder', 'isPinned', 'pinnedOrder', 'orderKey'])('throws on disallowed key %s', (key) => {
    expect(() => UpdateTopicSchema.parse({ name: 'x', [key]: 99 })).toThrow(/unrecognized/i)
  })

  it('accepts allowed fields', () => {
    const parsed = UpdateTopicSchema.parse({
      name: 'n',
      isNameManuallyEdited: true,
      assistantId: 'a1',
      groupId: GROUP_ID
    })
    expect(parsed).toEqual({ name: 'n', isNameManuallyEdited: true, assistantId: 'a1', groupId: GROUP_ID })
  })

  it('accepts null assistantId and null groupId', () => {
    expect(UpdateTopicSchema.parse({ assistantId: null, groupId: null })).toEqual({
      assistantId: null,
      groupId: null
    })
  })

  it('rejects non-UUID groupId', () => {
    expect(() => UpdateTopicSchema.parse({ groupId: 'not-a-uuid' })).toThrow()
  })
})

describe('SetActiveNodeSchema', () => {
  // descend was removed pending the ai-service merge (its renderer call sites
  // live there). Pinning the current shape here so a re-add without consumers
  // is caught by CI.
  it('rejects unknown keys (strict object)', () => {
    expect(() => SetActiveNodeSchema.parse({ nodeId: 'n1', descend: true })).toThrow()
  })

  it('accepts nodeId only', () => {
    expect(SetActiveNodeSchema.parse({ nodeId: 'n1' })).toEqual({ nodeId: 'n1' })
  })
})

describe('DuplicateTopicSchema', () => {
  it('accepts nodeId only', () => {
    expect(DuplicateTopicSchema.parse({ nodeId: 'n1' })).toEqual({
      nodeId: 'n1'
    })
  })

  it('accepts an optional trimmed name', () => {
    expect(DuplicateTopicSchema.parse({ nodeId: 'n1', name: '  Source (Copy)  ' })).toEqual({
      nodeId: 'n1',
      name: 'Source (Copy)'
    })
  })

  it('rejects blank or overlong names', () => {
    expect(() => DuplicateTopicSchema.parse({ nodeId: 'n1', name: '   ' })).toThrow()
    expect(() => DuplicateTopicSchema.parse({ nodeId: 'n1', name: 'x'.repeat(256) })).toThrow()
  })

  it('rejects unknown keys', () => {
    expect(() => DuplicateTopicSchema.parse({ nodeId: 'n1', includeDescendants: true })).toThrow()
  })
})

describe('deletedAt is read-only', () => {
  // deletedAt is set via Delete (move to Recycle Bin) and cleared via the Restore endpoints;
  // it must never be writable through the Create/Update DTOs.
  it('CreateTopicSchema rejects deletedAt', () => {
    expect(() => CreateTopicSchema.parse({ name: 'n', deletedAt: '2026-07-04T00:00:00.000Z' })).toThrow(/unrecognized/i)
  })

  it('UpdateTopicSchema rejects deletedAt', () => {
    expect(() => UpdateTopicSchema.parse({ deletedAt: null })).toThrow(/unrecognized/i)
  })
})

describe('ListTopicsQuerySchema', () => {
  it('accepts a boolean inTrash and defaults to absent', () => {
    expect(ListTopicsQuerySchema.parse({ inTrash: true })).toEqual({ inTrash: true })
    expect(ListTopicsQuerySchema.parse({})).toEqual({})
  })

  it('rejects a non-boolean inTrash (plain z.boolean, no coercion)', () => {
    expect(() => ListTopicsQuerySchema.parse({ inTrash: 'true' })).toThrow()
  })
})

// Malformed locale tags must fail at the API boundary, before Intl.Collator runs.
describe('localized name query', () => {
  it.each(['zh-CN', 'zh-TW', 'tr-TR', 'ar', 'ko', 'de-u-co-phonebk'])('accepts locale %s', (sortLocale) => {
    expect(ListTopicsQuerySchema.parse({ sortBy: 'name', sortLocale })).toEqual({ sortBy: 'name', sortLocale })
  })
  it.each(['', 'en_US', 'not a locale', 'en-u-ca-gregory-u-ca-buddhist'])(
    'rejects malformed locale %s',
    (sortLocale) => {
      expect(ListTopicsQuerySchema.safeParse({ sortBy: 'name', sortLocale }).success).toBe(false)
    }
  )
})
