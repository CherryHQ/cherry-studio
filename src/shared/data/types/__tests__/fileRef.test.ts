import { describe, expect, it } from 'vitest'

import {
  agentSessionMessageFileRefSchema,
  agentSessionMessageSourceType,
  chatMessageFileRefSchema,
  chatMessageSourceType,
  FileRefSchema,
  jobFileRefSchema,
  jobSourceType,
  miniAppLogoRef,
  paintingFileRefSchema,
  paintingSourceType,
  providerLogoRef,
  translateHistoryFileRefSchema,
  translateHistorySourceType
} from '../file'

const REF_ID = '11111111-2222-4333-8444-000000000001' // UUIDv4
const ENTRY_ID = '019606a0-0000-7000-8000-000000000001' // UUIDv7
const MESSAGE_ID = '33333333-4444-4555-8666-000000000002' // UUID (legacy chat ids may be v4)
const PAINTING_ID = '33333333-4444-4555-8666-000000000003' // UUIDv4 (painting.id)
const JOB_ID = '019606a0-0000-7000-8000-000000000009' // UUIDv7 (job.id is uuidPrimaryKeyOrdered)
const HISTORY_ID = '019606a0-0000-7000-8000-00000000000a' // UUIDv7 (translate_history.id is uuidPrimaryKeyOrdered)
const TS = 1700000000000

describe('chatMessageFileRefSchema', () => {
  function makeChatMessageRef(overrides: Record<string, unknown> = {}) {
    return {
      id: REF_ID,
      fileEntryId: ENTRY_ID,
      sourceType: chatMessageSourceType,
      sourceId: MESSAGE_ID,
      role: 'attachment',
      createdAt: TS,
      updatedAt: TS,
      ...overrides
    }
  }

  it('accepts a well-formed chat_message ref', () => {
    const parsed = chatMessageFileRefSchema.parse(makeChatMessageRef())
    expect(parsed.sourceType).toBe('chat_message')
    expect(parsed.sourceId).toBe(MESSAGE_ID)
    expect(parsed.role).toBe('attachment')
  })

  it('rejects role values outside the chat_message vocabulary', () => {
    for (const role of ['source', 'preview', 'thumbnail', '']) {
      expect(() => chatMessageFileRefSchema.parse(makeChatMessageRef({ role }))).toThrow()
    }
  })
})

describe('agentSessionMessageFileRefSchema', () => {
  it('accepts attachment and tool_output refs owned by an agent-session message', () => {
    const ref = {
      id: REF_ID,
      fileEntryId: ENTRY_ID,
      sourceType: agentSessionMessageSourceType,
      sourceId: MESSAGE_ID,
      role: 'attachment',
      createdAt: TS,
      updatedAt: TS
    }

    expect(agentSessionMessageFileRefSchema.parse(ref)).toEqual(ref)
    // #24555: persisted oversized tool outputs need `tool_output` refs to
    // survive the `delete_when_unreferenced` cleanup (mirrors chat_message).
    expect(agentSessionMessageFileRefSchema.parse({ ...ref, role: 'tool_output' })).toEqual({
      ...ref,
      role: 'tool_output'
    })
    expect(agentSessionMessageFileRefSchema.parse({ ...ref, role: 'author_avatar' })).toEqual({
      ...ref,
      role: 'author_avatar'
    })
  })
})

describe('paintingFileRefSchema', () => {
  function makePaintingRef(overrides: Record<string, unknown> = {}) {
    return {
      id: REF_ID,
      fileEntryId: ENTRY_ID,
      sourceType: paintingSourceType,
      sourceId: PAINTING_ID,
      role: 'output',
      createdAt: TS,
      updatedAt: TS,
      ...overrides
    }
  }

  it('accepts both painting roles (output/input — the two PaintingFiles buckets)', () => {
    for (const role of ['output', 'input']) {
      const parsed = paintingFileRefSchema.parse(makePaintingRef({ role }))
      expect(parsed).toMatchObject({ sourceType: 'painting', sourceId: PAINTING_ID, role })
    }
  })

  it('rejects role values outside the painting vocabulary', () => {
    for (const role of ['attachment', 'mask', 'thumbnail', '']) {
      expect(() => paintingFileRefSchema.parse(makePaintingRef({ role }))).toThrow()
    }
  })

  it('rejects a non-UUIDv4 sourceId (painting.id is uuidPrimaryKey v4)', () => {
    expect(() => paintingFileRefSchema.parse(makePaintingRef({ sourceId: 'not-a-uuid' }))).toThrow()
  })

  it('rejects sourceType other than the literal painting', () => {
    expect(() => paintingFileRefSchema.parse(makePaintingRef({ sourceType: 'chat_message' }))).toThrow()
  })
})

describe('single-file ref variants (provider_logo / mini_app_logo)', () => {
  it('accepts a well-formed roleless logo ref (free-string sourceId)', () => {
    for (const ref of [providerLogoRef, miniAppLogoRef]) {
      const parsed = ref.schema.parse({
        id: REF_ID,
        fileEntryId: ENTRY_ID,
        sourceType: ref.sourceType,
        sourceId: 'preset-or-uuid-id',
        createdAt: TS,
        updatedAt: TS
      })
      expect(parsed.sourceType).toBe(ref.sourceType)
      // Roleless: the variant has no `role` field (constant, unread downstream).
      expect('role' in parsed).toBe(false)
    }
  })

  it('drops a stray role rather than carrying it (the slot has no role field)', () => {
    const parsed = providerLogoRef.schema.parse({
      id: REF_ID,
      fileEntryId: ENTRY_ID,
      sourceType: providerLogoRef.sourceType,
      sourceId: 'p1',
      role: 'logo',
      createdAt: TS,
      updatedAt: TS
    })
    expect('role' in parsed).toBe(false)
  })
})

describe('jobFileRefSchema', () => {
  function makeJobRef(overrides: Record<string, unknown> = {}) {
    return {
      id: REF_ID,
      fileEntryId: ENTRY_ID,
      sourceType: jobSourceType,
      sourceId: JOB_ID,
      role: 'input',
      createdAt: TS,
      updatedAt: TS,
      ...overrides
    }
  }

  it('accepts both job roles (input/mask)', () => {
    for (const role of ['input', 'mask']) {
      const parsed = jobFileRefSchema.parse(makeJobRef({ role }))
      expect(parsed.role).toBe(role)
    }
  })

  it('rejects role values outside the job vocabulary', () => {
    for (const role of ['output', 'attachment', 'thumbnail', '']) {
      expect(() => jobFileRefSchema.parse(makeJobRef({ role }))).toThrow()
    }
  })

  it('rejects a non-UUID sourceId', () => {
    expect(() => jobFileRefSchema.parse(makeJobRef({ sourceId: 'not-a-uuid' }))).toThrow()
  })
})

describe('translateHistoryFileRefSchema', () => {
  function makeTranslateHistoryRef(overrides: Record<string, unknown> = {}) {
    return {
      id: REF_ID,
      fileEntryId: ENTRY_ID,
      sourceType: translateHistorySourceType,
      sourceId: HISTORY_ID,
      role: 'target',
      createdAt: TS,
      updatedAt: TS,
      ...overrides
    }
  }

  it('accepts both translate_history roles (source/target)', () => {
    for (const role of ['source', 'target']) {
      const parsed = translateHistoryFileRefSchema.parse(makeTranslateHistoryRef({ role }))
      expect(parsed.role).toBe(role)
    }
  })

  it('rejects role values outside the translate_history vocabulary', () => {
    for (const role of ['output', 'input', 'translated', '']) {
      expect(() => translateHistoryFileRefSchema.parse(makeTranslateHistoryRef({ role }))).toThrow()
    }
  })

  it('rejects a non-UUID sourceId', () => {
    expect(() => translateHistoryFileRefSchema.parse(makeTranslateHistoryRef({ sourceId: 'not-a-uuid' }))).toThrow()
  })
})

describe('FileRefSchema discriminated union', () => {
  it('dispatches to the chat_message variant', () => {
    const parsed = FileRefSchema.parse({
      id: REF_ID,
      fileEntryId: ENTRY_ID,
      sourceType: chatMessageSourceType,
      sourceId: MESSAGE_ID,
      role: 'attachment',
      createdAt: TS,
      updatedAt: TS
    })
    expect(parsed.sourceType).toBe('chat_message')
    // Narrow the heterogeneous union (single-file variants are roleless).
    if (parsed.sourceType === 'chat_message') expect(parsed.role).toBe('attachment')
  })

  it('dispatches to the painting variant', () => {
    const parsed = FileRefSchema.parse({
      id: REF_ID,
      fileEntryId: ENTRY_ID,
      sourceType: paintingSourceType,
      sourceId: PAINTING_ID,
      role: 'input',
      createdAt: TS,
      updatedAt: TS
    })
    expect(parsed.sourceType).toBe('painting')
  })

  it('dispatches to the job variant', () => {
    const parsed = FileRefSchema.parse({
      id: REF_ID,
      fileEntryId: ENTRY_ID,
      sourceType: jobSourceType,
      sourceId: JOB_ID,
      role: 'mask',
      createdAt: TS,
      updatedAt: TS
    })
    expect(parsed.sourceType).toBe('job')
    // Narrow the heterogeneous union (single-file variants are roleless).
    if (parsed.sourceType === 'job') expect(parsed.role).toBe('mask')
  })

  it('dispatches to the translate_history variant', () => {
    const parsed = FileRefSchema.parse({
      id: REF_ID,
      fileEntryId: ENTRY_ID,
      sourceType: translateHistorySourceType,
      sourceId: HISTORY_ID,
      role: 'source',
      createdAt: TS,
      updatedAt: TS
    })
    expect(parsed.sourceType).toBe('translate_history')
    // Narrow the heterogeneous union (single-file variants are roleless).
    if (parsed.sourceType === 'translate_history') expect(parsed.role).toBe('source')
  })

  it('rejects an unregistered sourceType (not in allSourceTypes)', () => {
    for (const sourceType of ['note', 'knowledge_item']) {
      expect(() =>
        FileRefSchema.parse({
          id: REF_ID,
          fileEntryId: ENTRY_ID,
          sourceType,
          sourceId: MESSAGE_ID,
          role: 'attachment',
          createdAt: TS,
          updatedAt: TS
        })
      ).toThrow()
    }
  })
})

describe('assistant avatar references', () => {
  it('accepts roleless owner slots and the dedicated frozen author role', () => {
    const common = { id: REF_ID, fileEntryId: ENTRY_ID, sourceId: MESSAGE_ID, createdAt: TS, updatedAt: TS }
    expect(FileRefSchema.parse({ ...common, sourceType: 'assistant_avatar' })).toEqual({
      ...common,
      sourceType: 'assistant_avatar'
    })
    expect(FileRefSchema.parse({ ...common, sourceType: 'chat_message', role: 'author_avatar' })).toEqual({
      ...common,
      sourceType: 'chat_message',
      role: 'author_avatar'
    })
  })
})
