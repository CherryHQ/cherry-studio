import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { redactionValueHitTable } from '@data/db/schemas/redactionAudit'
import { redactionAuditService, type RecordRedactionRequestInput } from '@data/services/RedactionAuditService'
import { hashRedactionValue } from '@main/ai/redaction/engine'
import { RedactionRetentionService } from '@main/ai/redaction/RedactionRetentionService'
import type { EncryptedRedactionValue } from '@main/utils/redactionValueCrypto'
import { DEFAULT_REDACTION_SETTINGS } from '@shared/data/types/redaction'

const mockCrypto = vi.hoisted(() => ({
  encryptRedactionOriginal: vi.fn<(original: string) => EncryptedRedactionValue>((original: string) => ({
    encryptedOriginal: `enc:${original}`,
    storageMode: 'encrypted'
  })),
  decryptRedactionOriginal: vi.fn((encrypted: string | null | undefined) =>
    encrypted && encrypted.startsWith('enc:') ? encrypted.slice(4) : null
  )
}))

vi.mock('@main/utils/redactionValueCrypto', () => mockCrypto)
vi.mock('@data/dataApiDataChange', () => ({
  notifyDataApiDataChange: vi.fn()
}))

const day = 86400000

function sample(createdAt = Date.now()): RecordRedactionRequestInput {
  const original = 'redis://demo:synthetic@db/0?token=private#fragment'
  return {
    requestId: 'test-request',
    sessionId: 'topic',
    sourceType: 'chat',
    sourceName: 'Chat',
    providerId: 'provider',
    providerName: 'Provider',
    modelId: 'model',
    status: 'redacted',
    createdAt,
    hits: [
      {
        valueHash: hashRedactionValue(original),
        original,
        maskedPreview: 'redis://demo:****@db/0?token=private#fragment',
        placeholder: '[CS_CONN_STR_1]',
        layer: 'secret',
        category: 'connection_string',
        occurrences: 1,
        restoredOccurrences: 0
      }
    ]
  }
}

describe('RedactionAuditService', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    vi.clearAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    mockCrypto.encryptRedactionOriginal.mockImplementation((original: string) => ({
      encryptedOriginal: `enc:${original}`,
      storageMode: 'encrypted'
    }))
    mockCrypto.decryptRedactionOriginal.mockImplementation((encrypted: string | null | undefined) =>
      encrypted && encrypted.startsWith('enc:') ? encrypted.slice(4) : null
    )
  })

  it('records audit summaries and hits atomically and aggregates overview, sources, and flow edges', () => {
    const now = Date.now()
    const email = 'alice@example.com'
    const emailHash = hashRedactionValue(email)

    const record = redactionAuditService.recordRequestAudit({
      requestId: 'req-1',
      sessionId: 'topic-1',
      sourceType: 'gateway',
      sourceName: 'Codex',
      providerId: 'openai',
      providerName: 'OpenAI',
      modelId: 'gpt-4o',
      status: 'redacted',
      restoredCount: 1,
      unrestoredCount: 1,
      createdAt: now,
      hits: [
        {
          valueHash: emailHash,
          original: email,
          maskedPreview: 'a***@example.com',
          placeholder: '[CS_EMAIL_1]',
          layer: 'rule',
          category: 'email',
          occurrences: 2,
          restoredOccurrences: 1
        }
      ]
    })

    expect(record.redactedCount).toBe(2)
    expect(record.distinctValueCount).toBe(1)
    expect(record.ruleHits).toBe(2)

    const overview = redactionAuditService.getOverviewStats(7, now)
    expect(overview.redactedCount).toBe(2)
    expect(overview.distinctValueCount).toBe(1)
    expect(overview.checkedRequestCount).toBe(1)
    expect(overview.restoredCount).toBe(1)
    expect(overview.unrestoredCount).toBe(1)
    expect(overview.sources[0]).toMatchObject({ sourceName: 'Codex', ruleOnlyCount: 1 })
    expect(overview.flowEdges[0]).toMatchObject({ sourceName: 'Codex', providerName: 'OpenAI', redactedCount: 2 })

    // Default detail & distinct value listings never leak decrypted plaintext automatically.
    const detail = redactionAuditService.getRequestDetail(record.id)
    expect(detail?.hits[0].maskedPreview).toBe('a***@example.com')
    expect(detail?.hits[0].canReveal).toBe(true)
    expect(JSON.stringify(detail)).not.toContain(email)

    const values = redactionAuditService.listDistinctValues({ days: 7 }, 'alice')
    expect(values).toHaveLength(1)
    expect(values[0].valueHash).toBe(emailHash)
    expect(JSON.stringify(values)).not.toContain(email)

    // Explicit reveal decrypts Option B encrypted value.
    expect(redactionAuditService.revealOriginalByHash(emailHash)).toBe(email)
  })

  it('degrades cleanly when encryption is unavailable (masked_only)', () => {
    mockCrypto.encryptRedactionOriginal.mockReturnValue({
      encryptedOriginal: null,
      storageMode: 'masked_only'
    })
    const hash = hashRedactionValue('sk-proj-secret-99999')
    const saved = redactionAuditService.recordRequestAudit({
      requestId: 'req-masked',
      sessionId: 'topic-2',
      sourceType: 'chat',
      sourceName: 'Cherry Chat',
      providerId: 'anthropic',
      providerName: 'Anthropic',
      modelId: 'claude-3-7',
      status: 'redacted',
      hits: [
        {
          valueHash: hash,
          original: 'sk-proj-secret-99999',
          maskedPreview: 'sk-p****999',
          placeholder: '[CS_API_KEY_1]',
          layer: 'secret',
          category: 'api_key',
          occurrences: 1,
          restoredOccurrences: 1
        }
      ]
    })

    const detail = redactionAuditService.getRequestDetail(saved.id)
    expect(detail?.hits[0].canReveal).toBe(false)
    expect(redactionAuditService.revealOriginalByHash(hash)).toBeNull()
  })

  it.each([true, false])(
    'never persists connection details in previews with encryption available = %s',
    (available) => {
      if (!available)
        mockCrypto.encryptRedactionOriginal.mockReturnValue({ encryptedOriginal: null, storageMode: 'masked_only' })
      const { id } = redactionAuditService.recordRequestAudit(sample())
      const row = application.get('DbService').getDb().select().from(redactionValueHitTable).get()
      expect(row?.maskedPreview).toBe('redis://****')
      expect(redactionAuditService.getRequestDetail(id)?.hits[0]).toMatchObject({
        maskedPreview: 'redis://****',
        canReveal: available
      })
      expect(redactionAuditService.listDistinctValues()[0].maskedPreview).toBe('redis://****')
    }
  )

  it('blocks every read and reveal as soon as retention shrinks, before physical cleanup', () => {
    const input = sample(Date.now() - 8 * day)
    const { id } = redactionAuditService.recordRequestAudit(input)
    const { valueHash, original } = input.hits[0]
    expect(redactionAuditService.revealOriginalByHash(valueHash)).toBe(original)
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.redaction.settings', {
      ...DEFAULT_REDACTION_SETTINGS,
      retentionDays: 7
    })
    expect.soft(redactionAuditService.getRequestDetail(id)).toBeNull()
    expect.soft(redactionAuditService.listRequests({ days: 30, search: 'private' })).toEqual([])
    expect.soft(redactionAuditService.listDistinctValues({ days: 30 })).toEqual([])
    expect.soft(redactionAuditService.getOverviewStats(30).checkedRequestCount).toBe(0)
    expect.soft(redactionAuditService.revealOriginalByHash(valueHash)).toBeNull()
    expect(redactionAuditService.cleanupExpired(7)).toBe(2)
  })

  it('uses the same seven UTC dates for the totals, timeline and lists', () => {
    const now = Date.UTC(2026, 10, 15, 12)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      redactionAuditService.recordRequestAudit(sample(now - 7 * day + 3600000))
      redactionAuditService.recordRequestAudit({ ...sample(now - 6.5 * day), requestId: 'boundary' })
      const stats = redactionAuditService.getOverviewStats(7, now)
      expect(stats.checkedRequestCount).toBe(stats.timeline.reduce((sum, item) => sum + item.checkedRequestCount, 0))
      expect(stats.redactedCount).toBe(1)
      expect(redactionAuditService.listRequests({ days: 7 }).map((row) => row.requestId)).toEqual(['boundary'])
      expect(redactionAuditService.listDistinctValues({ days: 7 })[0].requestCount).toBe(1)
    } finally {
      clock.mockRestore()
    }
  })

  it('commits all 3000 distinct hits and the request within the SQLite bind limit', () => {
    const input = sample()
    const hits = Array.from({ length: 3000 }, (_, i) => {
      const original = `id${i}@unit.test`
      return {
        ...input.hits[0],
        original,
        valueHash: hashRedactionValue(original),
        maskedPreview: 'i***@unit.test',
        placeholder: `[CS_EMAIL_${i + 1}]`,
        category: 'email' as const,
        layer: 'rule' as const
      }
    })
    const { id } = redactionAuditService.recordRequestAudit({ ...input, hits })
    expect(redactionAuditService.getRequestDetail(id)?.hits).toHaveLength(3000)
    expect(redactionAuditService.getOverviewStats().distinctValueCount).toBe(3000)
    expect(redactionAuditService.listDistinctValues({ offset: 2999 })).toHaveLength(1)
  })

  it('scrubs old previews and removes expired rows at startup, on retention changes and while running', async () => {
    vi.useFakeTimers()
    const service = new RedactionRetentionService()
    const db = application.get('DbService').getDb()
    const rows = () => db.select().from(redactionValueHitTable).all()
    try {
      const now = Date.now()
      for (const age of [31, 8, 6.99]) {
        const input = sample(now - age * day)
        redactionAuditService.recordRequestAudit({ ...input, requestId: String(age) })
      }
      db.update(redactionValueHitTable).set({ maskedPreview: sample().hits[0].maskedPreview }).run()
      await service._doInit()
      expect(rows()).toHaveLength(2)
      expect(rows().every((hit) => !hit.maskedPreview.includes('private'))).toBe(true)
      await application
        .get('PreferenceService')
        .set('feature.redaction.settings', { ...DEFAULT_REDACTION_SETTINGS, retentionDays: 7 })
      expect(rows()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(3600000)
      expect(rows()).toHaveLength(0)
    } finally {
      await service._doStop()
      vi.useRealTimers()
    }
  })

  it('cleans up expired rows and clears all rows', () => {
    const now = Date.now()
    const oldTs = now - 10 * 24 * 60 * 60 * 1000
    redactionAuditService.recordRequestAudit({
      requestId: 'old',
      sessionId: 's1',
      sourceType: 'chat',
      sourceName: 'Chat',
      providerId: 'p1',
      providerName: 'P1',
      modelId: 'm1',
      status: 'clean',
      createdAt: oldTs,
      hits: []
    })
    redactionAuditService.recordRequestAudit({
      requestId: 'recent',
      sessionId: 's2',
      sourceType: 'chat',
      sourceName: 'Chat',
      providerId: 'p1',
      providerName: 'P1',
      modelId: 'm1',
      status: 'clean',
      createdAt: now,
      hits: []
    })

    expect(redactionAuditService.cleanupExpired(7, now)).toBeGreaterThanOrEqual(1)
    expect(redactionAuditService.listRequests({ days: 30 })).toHaveLength(1)
    expect(redactionAuditService.listRequests({ days: 30 })[0].requestId).toBe('recent')

    redactionAuditService.clearAll()
    expect(redactionAuditService.listRequests({ days: 30 })).toHaveLength(0)
  })

  function enqueueEmail(requestId: string, createdAt = Date.now()) {
    const original = `${requestId}@example.com`
    const valueHash = hashRedactionValue(original)
    redactionAuditService.enqueueRequestAudit({
      requestId,
      sessionId: 'topic',
      sourceType: 'chat',
      sourceName: 'Chat',
      providerId: 'provider',
      providerName: 'Provider',
      modelId: 'model',
      status: 'redacted',
      createdAt,
      hits: [
        {
          valueHash,
          original,
          maskedPreview: `${original[0]}***@example.com`,
          placeholder: '[CS_EMAIL_1]',
          layer: 'rule',
          category: 'email',
          occurrences: 1,
          restoredOccurrences: 0
        }
      ]
    })
    return valueHash
  }

  it('discards only writes queued before a successful clear, even for requests with the same timestamp', async () => {
    const now = Date.now()
    const before = enqueueEmail('before', now)
    redactionAuditService.clearAll()
    const after = enqueueEmail('after', now)
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(redactionAuditService.revealOriginalByHash(before)).toBeNull()
    expect(redactionAuditService.revealOriginalByHash(after)).toBe('after@example.com')
    expect(redactionAuditService.listRequests().map((row) => row.requestId)).toEqual(['after'])
  })

  it('preserves pending writes when clearing the audit log fails', async () => {
    const pending = enqueueEmail('pending')
    dbh.sqlite.pragma('query_only = ON')
    try {
      expect(() => redactionAuditService.clearAll()).toThrow()
    } finally {
      dbh.sqlite.pragma('query_only = OFF')
      await new Promise<void>((resolve) => setImmediate(resolve))
    }

    expect(redactionAuditService.revealOriginalByHash(pending)).toBe('pending@example.com')
  })
})
