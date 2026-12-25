import { describe, expect, it } from 'vitest'

import {
  CreateKnowledgeBaseSchema,
  CreateKnowledgeItemSchema,
  DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
  DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
  isCompletedKnowledgeBase,
  isCompletedVectorKnowledgeBase,
  KNOWLEDGE_BASE_ERROR_MISSING_EMBEDDING_MODEL,
  KnowledgeAddItemInputSchema,
  KnowledgeBaseSchema,
  KnowledgeItemSchema,
  RestoreKnowledgeBaseSchema
} from '../../../types/knowledge'
import {
  KNOWLEDGE_BASES_MAX_LIMIT,
  ListKnowledgeBasesQuerySchema,
  ListKnowledgeItemsQuerySchema,
  UpdateKnowledgeBaseSchema
} from '../knowledges'

const KNOWLEDGE_BASE_ID = '11111111-1111-4111-8111-111111111111'
const SECOND_KNOWLEDGE_BASE_ID = '22222222-2222-4222-8222-222222222222'
const SOURCE_KNOWLEDGE_BASE_ID = '33333333-3333-4333-8333-333333333333'
const KNOWLEDGE_ITEM_ID = '0198f3f2-7d1a-7abc-8def-123456789abc'
const CONTAINER_KNOWLEDGE_ITEM_ID = '0198f3f2-7d1c-7abc-8def-123456789abc'
const GROUP_ID = '44444444-4444-4444-8444-444444444444'

describe('Knowledge base schemas', () => {
  it('accepts valid numeric tuning fields', () => {
    const result = CreateKnowledgeBaseSchema.safeParse({
      name: 'KB',
      dimensions: 1024,
      embeddingModelId: 'embed-model',
      groupId: GROUP_ID,
      chunkSize: 800,
      chunkOverlap: 120,
      threshold: 0.4,
      documentCount: 5
    })

    expect(result.success).toBe(true)
    if (!result.success) throw result.error
    expect(result.data.groupId).toBe(GROUP_ID)
    expect(result.data.threshold).toBe(0.4)
  })

  it('accepts a create request without an embedding model or dimensions (BM25-only)', () => {
    const result = CreateKnowledgeBaseSchema.safeParse({
      name: 'KB',
      groupId: GROUP_ID
    })

    expect(result.success).toBe(true)
  })

  it('rejects a half-set embedding model / dimensions pair', () => {
    expect(
      CreateKnowledgeBaseSchema.safeParse({
        name: 'KB',
        embeddingModelId: 'embed-model'
      }).success
    ).toBe(false)

    expect(
      CreateKnowledgeBaseSchema.safeParse({
        name: 'KB',
        dimensions: 1024
      }).success
    ).toBe(false)
  })

  it('rejects blank create group ids', () => {
    expect(
      CreateKnowledgeBaseSchema.safeParse({
        name: 'KB',
        dimensions: 1024,
        embeddingModelId: 'embed-model',
        groupId: '   '
      }).success
    ).toBe(false)
  })

  it('rejects invalid numeric tuning fields in create schema', () => {
    const result = CreateKnowledgeBaseSchema.safeParse({
      name: 'KB',
      dimensions: 1024,
      embeddingModelId: 'embed-model',
      chunkSize: 0,
      chunkOverlap: -1,
      documentCount: -1
    })

    expect(result.success).toBe(false)

    expect(
      CreateKnowledgeBaseSchema.safeParse({
        name: 'KB',
        dimensions: 1024,
        embeddingModelId: 'embed-model',
        threshold: 1.1
      }).success
    ).toBe(false)
  })

  it('rejects invalid create chunk relationships', () => {
    expect(
      CreateKnowledgeBaseSchema.safeParse({
        name: 'KB',
        dimensions: 1024,
        embeddingModelId: 'embed-model',
        chunkOverlap: 120
      }).success
    ).toBe(false)

    expect(
      CreateKnowledgeBaseSchema.safeParse({
        name: 'KB',
        dimensions: 1024,
        embeddingModelId: 'embed-model',
        chunkSize: 120,
        chunkOverlap: 120
      }).success
    ).toBe(false)
  })

  it('rejects extra fields in create schema', () => {
    const result = CreateKnowledgeBaseSchema.safeParse({
      name: 'KB',
      dimensions: 1024,
      embeddingModelId: 'embed-model',
      createdAt: '2026-04-10T00:00:00.000Z'
    })

    expect(result.success).toBe(false)
    expect(UpdateKnowledgeBaseSchema.safeParse({ threshold: 1.1 }).success).toBe(false)
  })

  it('validates restore-base DTOs', () => {
    const result = RestoreKnowledgeBaseSchema.safeParse({
      sourceBaseId: SOURCE_KNOWLEDGE_BASE_ID,
      name: '  Base 1_bak  ',
      dimensions: 3072,
      embeddingModelId: 'openai::text-embedding-3-large'
    })

    expect(result.success).toBe(true)
    if (!result.success) throw result.error
    expect(result.data.name).toBe('Base 1_bak')
  })

  it('accepts a BM25-only restore and rejects half-set embedding config', () => {
    expect(
      RestoreKnowledgeBaseSchema.safeParse({
        sourceBaseId: SOURCE_KNOWLEDGE_BASE_ID,
        name: 'Base 1 BM25',
        dimensions: null,
        embeddingModelId: null
      }).success
    ).toBe(true)

    expect(
      RestoreKnowledgeBaseSchema.safeParse({
        sourceBaseId: SOURCE_KNOWLEDGE_BASE_ID,
        name: 'Base 1 BM25',
        dimensions: 3072,
        embeddingModelId: null
      }).success
    ).toBe(false)
  })

  it('rejects extra fields in restore-base DTOs', () => {
    expect(
      RestoreKnowledgeBaseSchema.safeParse({
        sourceBaseId: SOURCE_KNOWLEDGE_BASE_ID,
        dimensions: 3072,
        embeddingModelId: 'openai::text-embedding-3-large',
        chunkSize: 800
      }).success
    ).toBe(false)
  })

  it('validates create-item DTO item shapes', () => {
    expect(
      CreateKnowledgeItemSchema.safeParse({
        type: 'note',
        data: { source: 'hello', content: 'hello' }
      }).success
    ).toBe(true)
  })

  it('uses create-item DTO shapes for runtime add-item inputs', () => {
    expect(
      KnowledgeAddItemInputSchema.safeParse({
        type: 'url',
        data: { source: 'https://example.com/docs', url: 'https://example.com/docs' },
        groupId: null
      }).success
    ).toBe(true)
    expect(
      KnowledgeAddItemInputSchema.safeParse({
        type: 'url',
        data: { source: 'not a valid URL', url: 'not a valid URL' },
        groupId: null
      }).success
    ).toBe(false)

    expect(
      KnowledgeAddItemInputSchema.safeParse({
        type: 'file',
        data: {
          source: '/docs/guide.md',
          path: '/docs/guide.md'
        }
      }).success
    ).toBe(true)

    expect(
      CreateKnowledgeItemSchema.safeParse({
        type: 'file',
        data: {
          source: '/docs/guide.md',
          path: '/docs/guide.md'
        }
      }).success
    ).toBe(false)

    expect(
      KnowledgeAddItemInputSchema.safeParse({
        type: 'file',
        data: {
          source: '/docs/guide.md',
          path: 'docs/guide.md'
        }
      }).success
    ).toBe(false)

    expect(
      KnowledgeAddItemInputSchema.safeParse({
        type: 'url',
        url: 'https://example.com/docs',
        name: 'Docs'
      }).success
    ).toBe(false)

    expect(
      KnowledgeAddItemInputSchema.safeParse({
        type: 'note',
        data: { source: 'hello', content: 'hello' }
      }).success
    ).toBe(true)

    expect(
      KnowledgeAddItemInputSchema.safeParse({
        type: 'note',
        content: 'hello',
        source: 'note-1'
      }).success
    ).toBe(false)
  })

  it('rejects extra fields in create-item and list query schemas', () => {
    expect(
      CreateKnowledgeItemSchema.safeParse({
        type: 'note',
        data: { source: 'hello', content: 'hello' },
        extra: true
      }).success
    ).toBe(false)

    expect(ListKnowledgeBasesQuerySchema.safeParse({ page: 1, limit: 20, extra: true }).success).toBe(false)
    // Cursor-paginated: a valid query plus an unknown field must be rejected.
    expect(
      ListKnowledgeItemsQuerySchema.safeParse({ cursor: '1700000000000:item-1', limit: 20, type: 'note' }).success
    ).toBe(true)
    expect(
      ListKnowledgeItemsQuerySchema.safeParse({ cursor: '1700000000000:item-1', limit: 20, type: 'note', extra: true })
        .success
    ).toBe(false)
  })

  it('rejects invalid numeric tuning fields in update schema', () => {
    const validBaseline = { chunkSize: 512, chunkOverlap: 50, documentCount: 3 }
    expect(UpdateKnowledgeBaseSchema.safeParse(validBaseline).success).toBe(true)

    // One invalid field per case: several invalid fields at once would let one
    // surviving validation hide the others.
    const invalidFields: Array<Record<string, unknown>> = [
      { chunkSize: -10 },
      { chunkSize: 0 },
      { chunkOverlap: -1 },
      { documentCount: -1 }
    ]
    for (const invalid of invalidFields) {
      expect(UpdateKnowledgeBaseSchema.safeParse({ ...validBaseline, ...invalid }).success).toBe(false)
    }
  })

  it('rejects invalid numeric tuning fields in entity schema', () => {
    const validBaseline = {
      id: KNOWLEDGE_BASE_ID,
      orderKey: 'a0',
      name: 'KB',
      dimensions: 1024,
      embeddingModelId: 'embed-model',
      groupId: null,
      status: 'completed',
      error: null,
      chunkSize: DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
      chunkOverlap: DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
      chunkStrategy: 'structured',
      chunkSeparator: '\\n\\n',
      threshold: 0.5,
      documentCount: 0,
      createdAt: '2026-04-10T00:00:00.000Z',
      updatedAt: '2026-04-10T00:00:00.000Z'
    }
    expect(KnowledgeBaseSchema.safeParse(validBaseline).success).toBe(true)

    // One invalid field per case: several invalid fields at once would let one
    // surviving validation hide the others.
    const invalidFields: Array<Record<string, unknown>> = [
      { chunkSize: 0 },
      { chunkOverlap: -1 },
      { threshold: -0.1 },
      { threshold: 2 },
      { documentCount: -1 }
    ]
    for (const invalid of invalidFields) {
      expect(KnowledgeBaseSchema.safeParse({ ...validBaseline, ...invalid }).success).toBe(false)
    }
  })

  it('accepts documentCount 0 for empty knowledge bases', () => {
    const result = KnowledgeBaseSchema.safeParse({
      id: KNOWLEDGE_BASE_ID,
      orderKey: 'a0',
      name: 'KB',
      dimensions: 1024,
      embeddingModelId: 'embed-model',
      groupId: null,
      status: 'completed',
      error: null,
      chunkSize: DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
      chunkOverlap: DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
      chunkStrategy: 'structured',
      chunkSeparator: '\\n\\n',
      documentCount: 0,
      createdAt: '2026-04-10T00:00:00.000Z',
      updatedAt: '2026-04-10T00:00:00.000Z'
    })

    expect(result.success).toBe(true)
    if (!result.success) throw result.error
    expect(result.data.documentCount).toBe(0)
  })

  it('accepts nullable groupId and requires persisted defaults in entity schema', () => {
    const result = KnowledgeBaseSchema.safeParse({
      id: KNOWLEDGE_BASE_ID,
      orderKey: 'a0',
      name: 'KB',
      dimensions: 1024,
      embeddingModelId: 'embed-model',
      groupId: null,
      status: 'completed',
      error: null,
      chunkSize: DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
      chunkOverlap: DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
      chunkStrategy: 'structured',
      chunkSeparator: '\\n\\n',
      threshold: 0.5,
      createdAt: '2026-04-10T00:00:00.000Z',
      updatedAt: '2026-04-10T00:00:00.000Z'
    })

    expect(result.success).toBe(true)
  })

  it('requires completed bases to have positive dimensions and allows failed bases with unknown dimensions', () => {
    const failedBase = {
      id: KNOWLEDGE_BASE_ID,
      orderKey: 'a0',
      name: 'KB',
      embeddingModelId: null,
      groupId: null,
      status: 'failed',
      error: KNOWLEDGE_BASE_ERROR_MISSING_EMBEDDING_MODEL,
      chunkSize: DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
      chunkOverlap: DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
      chunkStrategy: 'structured',
      chunkSeparator: '\\n\\n',
      createdAt: '2026-04-10T00:00:00.000Z',
      updatedAt: '2026-04-10T00:00:00.000Z'
    }
    const completedBase = {
      ...failedBase,
      embeddingModelId: 'embed-model',
      status: 'completed',
      error: null
    }

    expect(KnowledgeBaseSchema.safeParse({ ...completedBase, dimensions: null }).success).toBe(false)
    expect(KnowledgeBaseSchema.safeParse({ ...completedBase, dimensions: 0 }).success).toBe(false)
    expect(KnowledgeBaseSchema.safeParse({ ...failedBase, dimensions: null }).success).toBe(true)
    expect(KnowledgeBaseSchema.safeParse({ ...failedBase, dimensions: 0 }).success).toBe(false)
    expect(KnowledgeBaseSchema.safeParse({ ...failedBase, dimensions: 768 }).success).toBe(true)
  })

  it('requires persisted config to be present in entity schema', () => {
    expect(
      KnowledgeBaseSchema.safeParse({
        id: KNOWLEDGE_BASE_ID,
        orderKey: 'a0',
        name: 'KB',
        dimensions: 1024,
        embeddingModelId: 'embed-model',
        status: 'completed',
        error: null,
        createdAt: '2026-04-10T00:00:00.000Z',
        updatedAt: '2026-04-10T00:00:00.000Z'
      }).success
    ).toBe(false)

    expect(
      KnowledgeBaseSchema.safeParse({
        id: KNOWLEDGE_BASE_ID,
        orderKey: 'a0',
        name: 'KB',
        dimensions: 1024,
        embeddingModelId: 'embed-model',
        status: 'completed',
        error: null,
        chunkSize: DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
        chunkOverlap: DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
        createdAt: '2026-04-10T00:00:00.000Z',
        updatedAt: '2026-04-10T00:00:00.000Z'
      }).success
    ).toBe(false)
  })

  it('requires knowledge items to carry an explicit nullable error field', () => {
    expect(
      KnowledgeItemSchema.safeParse({
        id: KNOWLEDGE_ITEM_ID,
        baseId: KNOWLEDGE_BASE_ID,
        groupId: null,
        type: 'note',
        data: { source: 'hello', content: 'hello' },
        status: 'processing',
        error: null,
        createdAt: '2026-04-10T00:00:00.000Z',
        updatedAt: '2026-04-10T00:00:00.000Z'
      }).success
    ).toBe(true)

    expect(
      KnowledgeItemSchema.safeParse({
        id: KNOWLEDGE_ITEM_ID,
        baseId: KNOWLEDGE_BASE_ID,
        groupId: null,
        type: 'note',
        data: { source: 'hello', content: 'hello' },
        status: 'processing',
        createdAt: '2026-04-10T00:00:00.000Z',
        updatedAt: '2026-04-10T00:00:00.000Z'
      }).success
    ).toBe(false)
  })

  it('lets a file wait in preparing while its bytes are copied in, but not a note or url', () => {
    const preparing = (type: 'file' | 'note' | 'url', data: Record<string, string>) =>
      KnowledgeItemSchema.safeParse({
        id: KNOWLEDGE_ITEM_ID,
        baseId: KNOWLEDGE_BASE_ID,
        groupId: null,
        type,
        data,
        status: 'preparing',
        error: null,
        createdAt: '2026-04-10T00:00:00.000Z',
        updatedAt: '2026-04-10T00:00:00.000Z'
      }).success

    expect(preparing('file', { source: '/docs/report.pdf', relativePath: 'report.pdf' })).toBe(true)
    expect(preparing('note', { source: 'hello', content: 'hello' })).toBe(false)
    expect(preparing('url', { source: 'https://example.com', url: 'https://example.com' })).toBe(false)
  })

  it('uses status for knowledge item runtime progress', () => {
    expect(
      KnowledgeItemSchema.safeParse({
        id: KNOWLEDGE_ITEM_ID,
        baseId: KNOWLEDGE_BASE_ID,
        groupId: null,
        type: 'note',
        data: { source: 'hello', content: 'hello' },
        status: 'reading',
        error: null,
        createdAt: '2026-04-10T00:00:00.000Z',
        updatedAt: '2026-04-10T00:00:00.000Z'
      }).success
    ).toBe(true)

    expect(
      KnowledgeItemSchema.safeParse({
        id: KNOWLEDGE_ITEM_ID,
        baseId: KNOWLEDGE_BASE_ID,
        groupId: null,
        type: 'note',
        data: { source: 'hello', content: 'hello' },
        status: 'read',
        error: null,
        createdAt: '2026-04-10T00:00:00.000Z',
        updatedAt: '2026-04-10T00:00:00.000Z'
      }).success
    ).toBe(false)
  })

  it('rejects invalid knowledge item status error combinations', () => {
    const validItem = {
      id: KNOWLEDGE_ITEM_ID,
      baseId: KNOWLEDGE_BASE_ID,
      groupId: null,
      type: 'note' as const,
      data: { source: 'hello', content: 'hello' },
      createdAt: '2026-04-10T00:00:00.000Z',
      updatedAt: '2026-04-10T00:00:00.000Z'
    }

    expect(KnowledgeItemSchema.safeParse({ ...validItem, status: 'idle', error: null }).success).toBe(true)
    expect(KnowledgeItemSchema.safeParse({ ...validItem, status: 'completed', error: null }).success).toBe(true)
    expect(KnowledgeItemSchema.safeParse({ ...validItem, status: 'processing', error: null }).success).toBe(true)
    expect(KnowledgeItemSchema.safeParse({ ...validItem, status: 'reading', error: null }).success).toBe(true)
    expect(KnowledgeItemSchema.safeParse({ ...validItem, status: 'embedding', error: null }).success).toBe(true)
    expect(KnowledgeItemSchema.safeParse({ ...validItem, status: 'failed', error: 'read failed' }).success).toBe(true)
    expect(KnowledgeItemSchema.safeParse({ ...validItem, status: 'deleting', error: null }).success).toBe(true)

    expect(KnowledgeItemSchema.safeParse({ ...validItem, status: 'idle', phase: 'reading', error: null }).success).toBe(
      false
    )
    expect(KnowledgeItemSchema.safeParse({ ...validItem, status: 'completed', error: 'stale' }).success).toBe(false)
    expect(KnowledgeItemSchema.safeParse({ ...validItem, status: 'processing', error: 'stale' }).success).toBe(false)
    expect(
      KnowledgeItemSchema.safeParse({ ...validItem, status: 'failed', phase: 'reading', error: 'read failed' }).success
    ).toBe(false)
    expect(KnowledgeItemSchema.safeParse({ ...validItem, status: 'failed', error: '' }).success).toBe(false)
    expect(KnowledgeItemSchema.safeParse({ ...validItem, status: 'deleting', error: 'stale' }).success).toBe(false)
  })

  it('restricts progress statuses by knowledge item type', () => {
    const leafItem = {
      id: KNOWLEDGE_ITEM_ID,
      baseId: KNOWLEDGE_BASE_ID,
      groupId: null,
      type: 'note' as const,
      data: { source: 'leaf', content: 'leaf content' },
      status: 'processing' as const,
      error: null,
      createdAt: '2026-04-10T00:00:00.000Z',
      updatedAt: '2026-04-10T00:00:00.000Z'
    }
    const containerItem = {
      id: CONTAINER_KNOWLEDGE_ITEM_ID,
      baseId: KNOWLEDGE_BASE_ID,
      groupId: null,
      type: 'directory' as const,
      data: { source: '/docs' },
      status: 'processing' as const,
      error: null,
      createdAt: '2026-04-10T00:00:00.000Z',
      updatedAt: '2026-04-10T00:00:00.000Z'
    }

    expect(KnowledgeItemSchema.safeParse({ ...leafItem }).success).toBe(true)
    expect(KnowledgeItemSchema.safeParse({ ...leafItem, status: 'reading' }).success).toBe(true)
    expect(KnowledgeItemSchema.safeParse({ ...leafItem, status: 'embedding' }).success).toBe(true)
    expect(KnowledgeItemSchema.safeParse({ ...leafItem, status: 'preparing' }).success).toBe(false)

    expect(KnowledgeItemSchema.safeParse({ ...containerItem }).success).toBe(true)
    expect(KnowledgeItemSchema.safeParse({ ...containerItem, status: 'preparing' }).success).toBe(true)
    expect(KnowledgeItemSchema.safeParse({ ...containerItem, status: 'reading' }).success).toBe(false)
    expect(KnowledgeItemSchema.safeParse({ ...containerItem, status: 'embedding' }).success).toBe(false)
  })
})

it('accepts failed knowledge bases with a null embedding model id', () => {
  const result = KnowledgeBaseSchema.safeParse({
    id: SECOND_KNOWLEDGE_BASE_ID,
    orderKey: 'a0',
    name: 'KB nullable model',
    dimensions: 1024,
    embeddingModelId: null,
    groupId: null,
    status: 'failed',
    error: KNOWLEDGE_BASE_ERROR_MISSING_EMBEDDING_MODEL,
    chunkSize: DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
    chunkOverlap: DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
    chunkStrategy: 'structured',
    chunkSeparator: '\\n\\n',
    createdAt: '2026-04-10T00:00:00.000Z',
    updatedAt: '2026-04-10T00:00:00.000Z'
  })

  expect(result.success).toBe(true)
})

it('rejects invalid knowledge base status error combinations', () => {
  const validBase = {
    id: KNOWLEDGE_BASE_ID,
    orderKey: 'a0',
    name: 'KB',
    dimensions: 1024,
    groupId: null,
    chunkSize: DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
    chunkOverlap: DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
    chunkStrategy: 'structured',
    chunkSeparator: '\\n\\n',
    createdAt: '2026-04-10T00:00:00.000Z',
    updatedAt: '2026-04-10T00:00:00.000Z'
  }

  expect(
    KnowledgeBaseSchema.safeParse({
      ...validBase,
      embeddingModelId: 'embed-model',
      status: 'completed',
      error: null
    }).success
  ).toBe(true)
  expect(
    KnowledgeBaseSchema.safeParse({
      ...validBase,
      embeddingModelId: null,
      status: 'completed',
      error: null
    }).success
  ).toBe(false)
  expect(
    KnowledgeBaseSchema.safeParse({
      ...validBase,
      embeddingModelId: 'embed-model',
      status: 'completed',
      error: 'stale'
    }).success
  ).toBe(false)
  expect(
    KnowledgeBaseSchema.safeParse({
      ...validBase,
      embeddingModelId: null,
      status: 'failed',
      error: null
    }).success
  ).toBe(false)
  expect(
    KnowledgeBaseSchema.safeParse({
      ...validBase,
      embeddingModelId: null,
      status: 'failed',
      error: ''
    }).success
  ).toBe(false)
  expect(
    KnowledgeBaseSchema.safeParse({
      ...validBase,
      embeddingModelId: null,
      status: 'failed',
      error: 'unknown_error'
    }).success
  ).toBe(false)
})

it('accepts a paired embedding model + dimensions change in patch schema', () => {
  expect(
    UpdateKnowledgeBaseSchema.safeParse({ embeddingModelId: 'openai::text-embedding-3-small', dimensions: 1536 })
      .success
  ).toBe(true)
  expect(UpdateKnowledgeBaseSchema.safeParse({ embeddingModelId: null, dimensions: null }).success).toBe(true)
  expect(UpdateKnowledgeBaseSchema.safeParse({}).success).toBe(true)
})

it('rejects a half-set embedding model / dimensions pair in patch schema', () => {
  expect(UpdateKnowledgeBaseSchema.safeParse({ embeddingModelId: 'openai::text-embedding-3-small' }).success).toBe(
    false
  )
  expect(UpdateKnowledgeBaseSchema.safeParse({ dimensions: 1536 }).success).toBe(false)
  expect(UpdateKnowledgeBaseSchema.safeParse({ embeddingModelId: null }).success).toBe(false)
})

it('rejects a half-null embedding model / dimensions pair in patch schema even when both are provided', () => {
  expect(UpdateKnowledgeBaseSchema.safeParse({ embeddingModelId: null, dimensions: 1536 }).success).toBe(false)
  expect(
    UpdateKnowledgeBaseSchema.safeParse({ embeddingModelId: 'openai::text-embedding-3-small', dimensions: null })
      .success
  ).toBe(false)
})

it('accepts nullable model and processor clears in patch schema', () => {
  const result = UpdateKnowledgeBaseSchema.safeParse({
    rerankModelId: null,
    fileProcessorId: null
  })

  expect(result.success).toBe(true)
  if (!result.success) throw result.error
  expect(result.data).toEqual({
    rerankModelId: null,
    fileProcessorId: null
  })
})

it('rejects non-nullable optional config null clears in patch schema', () => {
  expect(UpdateKnowledgeBaseSchema.safeParse({ chunkSize: null }).success).toBe(false)
  expect(UpdateKnowledgeBaseSchema.safeParse({ chunkOverlap: null }).success).toBe(false)
  expect(UpdateKnowledgeBaseSchema.safeParse({ documentCount: null }).success).toBe(false)
  expect(UpdateKnowledgeBaseSchema.safeParse({ chunkSize: 1024, chunkOverlap: 200 }).success).toBe(true)
  expect(
    UpdateKnowledgeBaseSchema.safeParse({
      rerankModelId: 'rerank-1',
      fileProcessorId: 'processor-1',
      threshold: 0.3,
      documentCount: 5
    }).success
  ).toBe(true)
})

it('accepts only null or a non-blank groupId in knowledge patches', () => {
  expect(UpdateKnowledgeBaseSchema.safeParse({ groupId: null }).success).toBe(true)
  expect(UpdateKnowledgeBaseSchema.safeParse({ groupId: GROUP_ID }).success).toBe(true)
  expect(UpdateKnowledgeBaseSchema.safeParse({ groupId: '   ' }).success).toBe(false)
})

describe('isCompletedKnowledgeBase', () => {
  const completedBase = KnowledgeBaseSchema.parse({
    id: KNOWLEDGE_BASE_ID,
    orderKey: 'a0',
    name: 'KB',
    groupId: null,
    dimensions: 768,
    embeddingModelId: 'embed-model',
    status: 'completed',
    error: null,
    chunkSize: DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
    chunkOverlap: DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
    chunkStrategy: 'structured',
    chunkSeparator: '\\n\\n',
    createdAt: '2026-04-10T00:00:00.000Z',
    updatedAt: '2026-04-10T00:00:00.000Z'
  })

  it('accepts a completed vector base', () => {
    expect(isCompletedKnowledgeBase(completedBase)).toBe(true)
  })

  it('accepts a completed BM25-only base without an embedding model or dimensions', () => {
    const bm25Base = KnowledgeBaseSchema.parse({
      ...completedBase,
      embeddingModelId: null,
      dimensions: null
    })

    expect(isCompletedKnowledgeBase(bm25Base)).toBe(true)
  })

  it('rejects a failed base', () => {
    const failedBase = KnowledgeBaseSchema.parse({
      ...completedBase,
      status: 'failed',
      embeddingModelId: null,
      dimensions: null,
      error: KNOWLEDGE_BASE_ERROR_MISSING_EMBEDDING_MODEL
    })

    expect(isCompletedKnowledgeBase(failedBase)).toBe(false)
  })

  it('rejects a completed base that still carries an error', () => {
    expect(
      isCompletedKnowledgeBase({
        ...completedBase,
        error: KNOWLEDGE_BASE_ERROR_MISSING_EMBEDDING_MODEL
      })
    ).toBe(false)
  })
})

describe('isCompletedVectorKnowledgeBase', () => {
  const vectorBase = KnowledgeBaseSchema.parse({
    id: KNOWLEDGE_BASE_ID,
    orderKey: 'a0',
    name: 'KB',
    groupId: null,
    dimensions: 768,
    embeddingModelId: 'embed-model',
    status: 'completed',
    error: null,
    chunkSize: DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
    chunkOverlap: DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
    chunkStrategy: 'structured',
    chunkSeparator: '\\n\\n',
    createdAt: '2026-04-10T00:00:00.000Z',
    updatedAt: '2026-04-10T00:00:00.000Z'
  })

  it('accepts a completed base with an embedding model and positive integer dimensions', () => {
    expect(isCompletedVectorKnowledgeBase(vectorBase)).toBe(true)
  })

  it('rejects a completed BM25-only base with no embedding model or dimensions', () => {
    const bm25Base = KnowledgeBaseSchema.parse({
      ...vectorBase,
      embeddingModelId: null,
      dimensions: null
    })

    expect(isCompletedVectorKnowledgeBase(bm25Base)).toBe(false)
  })

  it('rejects illegal vector states the schema would never produce', () => {
    expect(isCompletedVectorKnowledgeBase({ ...vectorBase, dimensions: null })).toBe(false)
    expect(isCompletedVectorKnowledgeBase({ ...vectorBase, dimensions: 0 })).toBe(false)
    expect(isCompletedVectorKnowledgeBase({ ...vectorBase, embeddingModelId: null })).toBe(false)
  })

  it('rejects a failed base', () => {
    const failedBase = KnowledgeBaseSchema.parse({
      ...vectorBase,
      status: 'failed',
      embeddingModelId: null,
      dimensions: null,
      error: KNOWLEDGE_BASE_ERROR_MISSING_EMBEDDING_MODEL
    })

    expect(isCompletedVectorKnowledgeBase(failedBase)).toBe(false)
  })
})

describe('ListKnowledgeBasesQuerySchema', () => {
  it('trims list search terms', () => {
    expect(ListKnowledgeBasesQuerySchema.parse({ search: '  docs  ' })).toMatchObject({
      search: 'docs'
    })
  })

  it('accepts cursor and max limit and rejects the old page field', () => {
    expect(ListKnowledgeBasesQuerySchema.parse({ cursor: 'next-page', limit: KNOWLEDGE_BASES_MAX_LIMIT })).toEqual({
      cursor: 'next-page',
      limit: KNOWLEDGE_BASES_MAX_LIMIT
    })
    expect(ListKnowledgeBasesQuerySchema.safeParse({ page: 2, limit: 20 }).success).toBe(false)
    expect(() => ListKnowledgeBasesQuerySchema.parse({ search: '   ' })).toThrow()
  })

  it('accepts exact ids up to the collection limit', () => {
    const ids = Array.from({ length: KNOWLEDGE_BASES_MAX_LIMIT }, (_, index) => `base-${index}`)

    expect(ListKnowledgeBasesQuerySchema.parse({ ids }).ids).toEqual(ids)
    expect(ListKnowledgeBasesQuerySchema.safeParse({ ids: [] }).success).toBe(false)
    expect(ListKnowledgeBasesQuerySchema.safeParse({ ids: [...ids, 'overflow'] }).success).toBe(false)
  })

  it('accepts sort and updatedAtFrom query fields', () => {
    expect(
      ListKnowledgeBasesQuerySchema.parse({
        sortBy: 'updatedAt',
        sortOrder: 'desc',
        updatedAtFrom: '2026-05-01T00:00:00.000Z'
      })
    ).toMatchObject({
      sortBy: 'updatedAt',
      sortOrder: 'desc',
      updatedAtFrom: '2026-05-01T00:00:00.000Z'
    })
  })

  it('rejects invalid sort and updatedAtFrom query fields', () => {
    expect(ListKnowledgeBasesQuerySchema.safeParse({ sortBy: 'bogus' }).success).toBe(false)
    expect(ListKnowledgeBasesQuerySchema.safeParse({ sortOrder: 'bogus' }).success).toBe(false)
    expect(ListKnowledgeBasesQuerySchema.safeParse({ updatedAtFrom: 'today' }).success).toBe(false)
    expect(ListKnowledgeBasesQuerySchema.safeParse({ updatedAtFrom: 1 }).success).toBe(false)
    expect(ListKnowledgeBasesQuerySchema.safeParse({ orderBy: 'desc' }).success).toBe(false)
  })
})
