import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { redactionAuditService } from '@data/services/RedactionAuditService'
import { hashRedactionValue } from '@main/ai/redaction/engine'
import type { EncryptedRedactionValue } from '@main/utils/redactionValueCrypto'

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

describe('RedactionAuditService', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    vi.clearAllMocks()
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

    const values = redactionAuditService.listDistinctValues({ days: 7, search: 'alice' })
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
