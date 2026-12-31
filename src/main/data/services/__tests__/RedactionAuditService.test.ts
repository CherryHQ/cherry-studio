import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { redactionHandlers as dataHandlers } from '@data/api/handlers/redaction'
import { agentTable } from '@data/db/schemas/agent'
import { agentProviderBindingTable, agentProviderTable, localRuntimeTable } from '@data/db/schemas/agentProvider'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentAvatarFileRefTable } from '@data/db/schemas/fileRelations'
import { redactionRequestAuditTable, redactionValueHitTable } from '@data/db/schemas/redactionAudit'
import {
  redactionAuditService,
  type RecordRedactionHitInput,
  type RecordRedactionRequestInput
} from '@data/services/RedactionAuditService'
import type { EncryptedRedactionValue } from '@data/services/redactionValueCrypto'
import { hashRedactionValue } from '@main/ai/redaction/engine'
import { RedactionRetentionService } from '@main/ai/redaction/RedactionRetentionService'
import { redactionHandlers as ipcHandlers } from '@main/ipc/handlers/redaction'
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

vi.mock('@data/services/redactionValueCrypto', () => mockCrypto)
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
        placeholder: '[CS_CONN_STR_1]',
        layer: 'secret',
        category: 'connection_string',
        occurrences: 1,
        restoredOccurrences: 0
      }
    ]
  }
}

function emailHit(original: string): RecordRedactionHitInput {
  return {
    valueHash: hashRedactionValue(original),
    original,
    placeholder: '[CS_EMAIL_1]',
    layer: 'rule',
    category: 'email',
    occurrences: 1,
    restoredOccurrences: 0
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

  it('keeps legacy exception text out of the audit list and detail response', () => {
    const request = redactionAuditService.recordRequestAudit({ ...sample(), status: 'degraded', hits: [] })
    dbh.sqlite
      .prepare('UPDATE redaction_request_audit SET degraded_reason = ? WHERE id = ?')
      .run('Error in /private/input', request.id)
    expect(redactionAuditService.listRequests()[0].degradedReason).toBe('scan_failed')
    expect(redactionAuditService.getRequestDetail(request.id)?.request.degradedReason).toBe('scan_failed')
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

  it('keeps original matching behind managed IPC even when a legacy DataApi request includes a keyword', async () => {
    const original = 'contact@example.com'
    redactionAuditService.recordRequestAudit({ ...sample(), hits: [emailHit(original)] })
    redactionAuditService.recordRequestAudit({ ...sample(), requestId: 'other', hits: [emailHit('other@example.com')] })
    const query = { days: 7, search: 'contact' } as const
    expect(await dataHandlers['/redaction/requests'].GET({ query })).toHaveLength(2)
    expect(await dataHandlers['/redaction/values'].GET({ query })).toHaveLength(2)
    expect(mockCrypto.decryptRedactionOriginal).not.toHaveBeenCalled()

    const context = { senderId: 'settings' }
    const requests = await ipcHandlers['redaction.search_requests'](query, context)
    const values = await ipcHandlers['redaction.search_values'](query, context)
    expect(requests.map((row) => row.requestId)).toEqual(['test-request'])
    expect(values.map((row) => row.valueHash)).toEqual([hashRedactionValue(original)])
    expect(JSON.stringify({ requests, values })).not.toContain(original)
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

  it('generates safe masked-only previews even when a legacy caller supplies plaintext', () => {
    mockCrypto.encryptRedactionOriginal.mockReturnValue({ encryptedOriginal: null, storageMode: 'masked_only' })
    const input = sample()
    const originals = ['x', '*', '***', 'abcd****xyz', 'a@example.com', 'unmasked-password']
    const hits = originals.map((original, index): RecordRedactionHitInput & { maskedPreview: string } => ({
      ...input.hits[0],
      original,
      valueHash: hashRedactionValue(original),
      maskedPreview: original,
      placeholder: `[CS_CUSTOM_${index + 1}]`,
      category: original.includes('@') ? 'email' : 'password'
    }))

    redactionAuditService.recordRequestAudit({ ...input, hits })
    const rows = application.get('DbService').getDb().select().from(redactionValueHitTable).all()
    expect(rows).toHaveLength(originals.length)
    for (const { original, valueHash } of hits) {
      const row = rows.find((item) => item.valueHash === valueHash)
      expect(row?.encryptedOriginal).toBeNull()
      expect(row?.maskedPreview).not.toContain(original)
      if (original.includes('@')) expect(row?.maskedPreview).toBe('***@example.com')
    }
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
    expect.soft(redactionAuditService.listRequests({ days: 30 }, 'private')).toEqual([])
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

  it('paginates requests and value groups deterministically across tied dates and counts', () => {
    const now = Date.now()
    const originals = Array.from({ length: 270 }, (_, index) => `user${index}@example.com`)
    const records = originals.map((original, index) =>
      redactionAuditService.recordRequestAudit({ ...sample(now), requestId: `r${index}`, hits: [emailHit(original)] })
    )
    const orderedRecords = records.sort((a, b) => b.id.localeCompare(a.id))
    const orderedHashes = originals.map(hashRedactionValue).sort()

    for (const search of [undefined, '@EXAMPLE.COM']) {
      const filter = { limit: 10, offset: 250 }
      const requests = redactionAuditService.listRequests(filter, search)
      const values = redactionAuditService.listDistinctValues(filter, search)
      expect(requests).toEqual(orderedRecords.slice(250, 260))
      expect(values.map((row) => row.valueHash)).toEqual(orderedHashes.slice(250, 260))
    }
    expect(mockCrypto.decryptRedactionOriginal).not.toHaveBeenCalled()
  })

  it('aggregates matching hits across layers, counting each request once and using the latest classification', () => {
    const now = Date.now()
    const email = emailHit('contact@example.com')
    const password: RecordRedactionHitInput = {
      ...email,
      category: 'password',
      layer: 'secret',
      placeholder: '[CS_PASSWORD_1]',
      occurrences: 2,
      restoredOccurrences: 1
    }
    redactionAuditService.recordRequestAudit({ ...sample(now - 1000), hits: [password, email] })
    mockCrypto.encryptRedactionOriginal.mockReturnValueOnce({ encryptedOriginal: null, storageMode: 'masked_only' })
    redactionAuditService.recordRequestAudit({
      ...sample(now),
      requestId: 'gateway',
      sourceType: 'gateway',
      sourceName: 'Client',
      providerId: 'second',
      providerName: 'Second',
      hits: [password]
    })

    expect(redactionAuditService.listDistinctValues()).toMatchObject([
      {
        valueHash: email.valueHash,
        totalOccurrences: 5,
        restoredOccurrences: 2,
        requestCount: 2,
        layer: 'secret',
        category: 'password',
        lastSeenAt: now,
        sources: ['Client', 'Chat'],
        providers: ['Second', 'Provider'],
        canReveal: true
      }
    ])
    expect(redactionAuditService.listDistinctValues({ layer: 'rule' })).toMatchObject([
      {
        totalOccurrences: 1,
        restoredOccurrences: 0,
        requestCount: 1,
        category: 'email',
        sources: ['Chat'],
        providers: ['Provider']
      }
    ])
    expect(redactionAuditService.listDistinctValues({ sourceType: 'gateway', providerId: 'second' })).toMatchObject([
      {
        totalOccurrences: 2,
        canReveal: false,
        sources: ['Client']
      }
    ])
    expect(redactionAuditService.listDistinctValues({ sourceType: 'gateway', providerId: 'provider' })).toEqual([])
    expect(redactionAuditService.listDistinctValues({ sourceType: 'gateway' }, 'contact')).toEqual([])
  })

  it('reuses only successful original matches per search and still checks every preview', () => {
    const now = Date.now()
    const email = emailHit('contact@example.com')
    const password: RecordRedactionHitInput = { ...email, category: 'password', layer: 'secret' }
    const save = (requestId: string, age: number, hit: RecordRedactionHitInput) =>
      redactionAuditService.recordRequestAudit({ ...sample(now - age), requestId, hits: [hit] })

    mockCrypto.encryptRedactionOriginal.mockReturnValueOnce({
      encryptedOriginal: 'unreadable',
      storageMode: 'encrypted'
    })
    save('unreadable', 0, password)
    save('first', 1, password)
    save('second', 2, password)
    mockCrypto.encryptRedactionOriginal.mockReturnValueOnce({ encryptedOriginal: null, storageMode: 'masked_only' })
    save('masked', 3, email)

    const searchIds = (search: string) => redactionAuditService.listRequests({}, search).map((row) => row.requestId)
    expect(searchIds('contact')).toEqual(['first', 'second'])
    expect(mockCrypto.decryptRedactionOriginal).toHaveBeenCalledTimes(2)

    mockCrypto.decryptRedactionOriginal.mockClear()
    expect(searchIds('***@example.com')).toEqual(['masked'])
    expect(mockCrypto.decryptRedactionOriginal).toHaveBeenCalledTimes(2)
    expect(redactionAuditService.listDistinctValues({}, '***@example.com')).toMatchObject([
      { valueHash: email.valueHash, requestCount: 4 }
    ])
    expect(mockCrypto.decryptRedactionOriginal).toHaveBeenCalledTimes(2)
  })

  it('applies search before pagination and avoids decrypting excluded or later results', () => {
    const now = Date.now()
    for (const [index, requestId] of ['older', 'second', 'first', 'excluded'].entries()) {
      redactionAuditService.recordRequestAudit({
        ...sample(now - 100 + index),
        requestId,
        providerId: requestId === 'excluded' ? 'other' : 'provider',
        hits: [emailHit(`${requestId}-needle@example.com`)]
      })
    }
    redactionAuditService.recordRequestAudit({
      ...sample(now),
      requestId: 'metadata',
      sourceName: 'Needle',
      hits: [emailHit('metadata@example.com')]
    })

    const filter = { providerId: 'provider', limit: 1, offset: 1 }
    const search = ' NEEDLE '
    expect(redactionAuditService.listRequests(filter, search).map((row) => row.requestId)).toEqual(['first'])
    expect(mockCrypto.decryptRedactionOriginal).not.toHaveBeenCalledWith('enc:metadata@example.com')
    expect(mockCrypto.decryptRedactionOriginal).not.toHaveBeenCalledWith('enc:second-needle@example.com')
    expect(redactionAuditService.listDistinctValues(filter, search).map((row) => row.valueHash)).toEqual([
      hashRedactionValue('second-needle@example.com')
    ])
    expect(mockCrypto.decryptRedactionOriginal).not.toHaveBeenCalledWith('enc:excluded-needle@example.com')
    expect(mockCrypto.decryptRedactionOriginal).not.toHaveBeenCalledWith('enc:older-needle@example.com')
  })

  it('commits all 3000 distinct hits and the request within the SQLite bind limit', () => {
    const input = sample()
    const hits = Array.from({ length: 3000 }, (_, i) => ({
      ...emailHit(`id${i}@unit.test`),
      placeholder: `[CS_EMAIL_${i + 1}]`
    }))
    const { id } = redactionAuditService.recordRequestAudit({ ...input, hits })
    expect(redactionAuditService.getRequestDetail(id)?.hits).toHaveLength(3000)
    expect(redactionAuditService.getOverviewStats().distinctValueCount).toBe(3000)
    expect(redactionAuditService.listDistinctValues({ offset: 2999 })).toHaveLength(1)
  })

  it('rolls back the request and earlier batches when the final hit violates a database constraint', () => {
    const input = sample()
    const hits = Array.from({ length: 200 }, (_, i) => emailHit(`id${i}@unit.test`))
    hits.push({ ...input.hits[0], layer: 'invalid' as RecordRedactionHitInput['layer'] })

    expect(() => redactionAuditService.recordRequestAudit({ ...input, hits })).toThrow(
      /CHECK constraint failed: redaction_value_hit_layer_check/
    )
    const db = application.get('DbService').getDb()
    expect(db.select().from(redactionRequestAuditTable).all()).toEqual([])
    expect(db.select().from(redactionValueHitTable).all()).toEqual([])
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
      db.update(redactionValueHitTable).set({ maskedPreview: 'redis://demo:****@db/0?token=private#fragment' }).run()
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

  it('preserves request-time agent identity across session reassignment and keeps legacy rows generic', () => {
    const now = Date.now()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-1', name: 'Workspace', path: '/tmp/ws-1', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentTable)
      .values([
        {
          id: 'agent-reviewer',
          type: 'claude-code',
          name: 'Reviewer',
          instructions: '',
          configuration: { avatar: '🐝' },
          orderKey: 'a0'
        },
        {
          id: 'agent-builder',
          type: 'local',
          name: 'Builder',
          instructions: '',
          configuration: {},
          orderKey: 'a1'
        }
      ])
      .run()
    dbh.db.insert(agentProviderTable).values({ id: 'ap-1', presetId: 'opencode' }).run()
    dbh.db
      .insert(localRuntimeTable)
      .values({
        id: 'rt-1',
        name: 'OpenCode',
        presetId: 'opencode',
        currentProviderId: 'ap-1',
        enabled: true,
        defaultModel: { kind: 'native-default' }
      })
      .run()
    dbh.db
      .insert(agentProviderBindingTable)
      .values({
        agentId: 'agent-builder',
        runtimeId: 'rt-1',
        enabled: true,
        model: { kind: 'native-default' }
      })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'sess-shared',
        agentId: 'agent-reviewer',
        workspaceId: 'ws-1',
        name: 'Shared session',
        orderKey: 'a0'
      })
      .run()

    const reviewerRow = redactionAuditService.recordRequestAudit({
      ...sample(now - 2000),
      requestId: 'req-reviewer',
      sessionId: 'sess-shared',
      sourceType: 'agent',
      sourceName: 'Reviewer',
      sourceAgentId: 'agent-reviewer'
    })
    const legacyRow = redactionAuditService.recordRequestAudit({
      ...sample(now - 1000),
      requestId: 'req-legacy',
      sessionId: 'sess-shared',
      sourceType: 'agent',
      sourceName: 'Agent'
    })

    // Reassign the same session to Builder (an OpenCode local agent).
    dbh.db
      .update(agentSessionTable)
      .set({ agentId: 'agent-builder' })
      .where(eq(agentSessionTable.id, 'sess-shared'))
      .run()

    const listed = redactionAuditService.listRequests()
    expect(listed.find((row) => row.id === reviewerRow.id)).toMatchObject({
      sourceName: 'Reviewer',
      sourceAgentId: 'agent-reviewer',
      sourceAgentType: 'claude-code',
      sourceAgentAvatar: '🐝'
    })
    expect(listed.find((row) => row.id === reviewerRow.id)?.sourceAgentPresetId).toBeUndefined()

    const listedLegacy = listed.find((row) => row.id === legacyRow.id)
    expect(listedLegacy?.sourceName).toBe('Agent')
    expect(listedLegacy?.sourceAgentId).toBeUndefined()
    expect(listedLegacy?.sourceAgentType).toBeUndefined()
    expect(listedLegacy?.sourceAgentPresetId).toBeUndefined()

    expect(redactionAuditService.getRequestDetail(reviewerRow.id)?.request).toMatchObject({
      sourceName: 'Reviewer',
      sourceAgentId: 'agent-reviewer',
      sourceAgentType: 'claude-code'
    })
    expect(redactionAuditService.getRequestDetail(legacyRow.id)?.request.sourceAgentId).toBeUndefined()

    expect(redactionAuditService.listRequests({}, 'Builder')).toEqual([])
    expect(redactionAuditService.listRequests({}, 'OpenCode')).toEqual([])
    expect(redactionAuditService.listRequests({}, 'Reviewer').map((row) => row.id)).toEqual([reviewerRow.id])

    const sourceNames = redactionAuditService.getOverviewStats(30, now).sources.map((s) => s.sourceName)
    expect(sourceNames).toContain('Reviewer')
    expect(sourceNames).toContain('Agent')
    expect(sourceNames).not.toContain('Builder')

    const valueSources = redactionAuditService.listDistinctValues().flatMap((v) => v.sources)
    expect(valueSources).toContain('Reviewer')
    expect(valueSources).toContain('Agent')
    expect(valueSources).not.toContain('Builder')

    // A request recorded under Builder persists Builder's id and matches preset search.
    const builderRow = redactionAuditService.recordRequestAudit({
      ...sample(now),
      requestId: 'req-builder',
      sessionId: 'sess-shared',
      sourceType: 'agent',
      sourceName: 'Builder',
      sourceAgentId: 'agent-builder'
    })
    expect(redactionAuditService.listRequests({}, 'OpenCode').map((row) => row.id)).toEqual([builderRow.id])
    expect(redactionAuditService.getRequestDetail(builderRow.id)?.request).toMatchObject({
      sourceName: 'Builder',
      sourceAgentId: 'agent-builder',
      sourceAgentType: 'local',
      sourceAgentPresetId: 'opencode'
    })
  })

  it('prefers uploaded Cherry agent avatar images over stored emoji fallbacks', () => {
    const now = Date.now()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-avatar', name: 'Workspace', path: '/tmp/ws-avatar', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent-uploaded',
        type: 'claude-code',
        name: 'Uploader',
        instructions: '',
        configuration: { avatar: '🐝' },
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'sess-uploaded',
        agentId: 'agent-uploaded',
        workspaceId: 'ws-avatar',
        name: 'Avatar session',
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(fileEntryTable)
      .values({
        id: 'file-avatar-1',
        origin: 'internal',
        name: 'avatar',
        ext: 'webp',
        size: 128,
        cleanupPolicy: 'manual'
      })
      .run()
    dbh.db
      .insert(agentAvatarFileRefTable)
      .values({
        id: 'ref-avatar-1',
        fileEntryId: 'file-avatar-1',
        sourceId: 'agent-uploaded'
      })
      .run()

    const expectedUrl = application.get('FileManager').getUrl('file-avatar-1')
    expect(redactionAuditService.resolveAgentSourceAttribution('agent-session:sess-uploaded')).toMatchObject({
      agentId: 'agent-uploaded',
      name: 'Uploader',
      agentType: 'claude-code',
      avatar: expectedUrl
    })

    const inserted = redactionAuditService.recordRequestAudit({
      ...sample(now),
      requestId: 'req-uploaded',
      sessionId: 'sess-uploaded',
      sourceType: 'agent',
      sourceName: 'Uploader',
      sourceAgentId: 'agent-uploaded'
    })
    expect(redactionAuditService.listRequests()[0]?.sourceAgentAvatar).toBe(expectedUrl)
    expect(redactionAuditService.getRequestDetail(inserted.id)?.request.sourceAgentAvatar).toBe(expectedUrl)
  })

  it('resolves renamed agent display names unconditionally and groups summaries by sourceAgentId', () => {
    const now = Date.now()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-rename', name: 'Workspace', path: '/tmp/ws-rename', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent-rename',
        type: 'local',
        name: 'Old Name',
        instructions: '',
        configuration: {},
        orderKey: 'a0'
      })
      .run()
    dbh.db.insert(agentProviderTable).values({ id: 'ap-rename', presetId: 'opencode' }).run()
    dbh.db
      .insert(localRuntimeTable)
      .values({
        id: 'rt-rename',
        name: 'OpenCode',
        presetId: 'opencode',
        currentProviderId: 'ap-rename',
        enabled: true,
        defaultModel: { kind: 'native-default' }
      })
      .run()
    dbh.db
      .insert(agentProviderBindingTable)
      .values({
        agentId: 'agent-rename',
        runtimeId: 'rt-rename',
        enabled: true,
        model: { kind: 'native-default' }
      })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'sess-rename',
        agentId: 'agent-rename',
        workspaceId: 'ws-rename',
        name: 'Rename session',
        orderKey: 'a0'
      })
      .run()

    const before = redactionAuditService.recordRequestAudit({
      ...sample(now - 2000),
      requestId: 'before-rename',
      sessionId: 'sess-rename',
      sourceType: 'agent',
      sourceName: 'Old Name',
      sourceAgentId: 'agent-rename'
    })

    dbh.db.update(agentTable).set({ name: 'Renamed Agent' }).where(eq(agentTable.id, 'agent-rename')).run()

    redactionAuditService.recordRequestAudit({
      ...sample(now - 1000),
      requestId: 'after-rename',
      sessionId: 'sess-rename',
      sourceType: 'agent',
      sourceName: 'Renamed Agent',
      sourceAgentId: 'agent-rename'
    })

    expect(redactionAuditService.listRequests().map((row) => row.sourceName)).toEqual([
      'Renamed Agent',
      'Renamed Agent'
    ])
    expect(redactionAuditService.getRequestDetail(before.id)?.request.sourceName).toBe('Renamed Agent')

    const overview = redactionAuditService.getOverviewStats(30, now)
    expect(overview.sources).toHaveLength(1)
    expect(overview.sources[0]).toMatchObject({
      sourceName: 'Renamed Agent',
      checkedRequestCount: 2,
      redactedCount: 2
    })
    expect(overview.flowEdges).toHaveLength(1)
    expect(overview.flowEdges[0]).toMatchObject({ sourceName: 'Renamed Agent', requestCount: 2 })

    expect(redactionAuditService.listDistinctValues().map((v) => v.sources)).toEqual([['Renamed Agent']])
    expect(redactionAuditService.listRequests({}, 'Renamed Agent')).toHaveLength(2)
    expect(redactionAuditService.listRequests({}, 'Old Name')).toEqual([])

    // Deleting the agent falls back to each row's stored request-time name while keeping sourceAgentId.
    dbh.db.delete(agentTable).where(eq(agentTable.id, 'agent-rename')).run()
    const afterDelete = redactionAuditService.listRequests()
    expect(afterDelete.map((row) => ({ name: row.sourceName, id: row.sourceAgentId }))).toEqual([
      { name: 'Renamed Agent', id: 'agent-rename' },
      { name: 'Old Name', id: 'agent-rename' }
    ])
  })

  it('keeps CLI icon fallback for untouched local agents and resolves custom avatars for configured local agents', () => {
    const now = Date.now()
    dbh.db
      .insert(agentTable)
      .values([
        {
          id: 'agent-base-local',
          type: 'local',
          name: 'OpenCode',
          instructions: '',
          configuration: {},
          orderKey: 'a0'
        },
        {
          id: 'agent-custom-local',
          type: 'local',
          name: 'Custom Profile',
          instructions: '',
          configuration: { avatar: 'cherry-ip:fox:emerald' },
          orderKey: 'a1'
        }
      ])
      .run()
    dbh.db.insert(agentProviderTable).values({ id: 'ap-local-shared', presetId: 'opencode' }).run()
    dbh.db
      .insert(localRuntimeTable)
      .values({
        id: 'rt-local-shared',
        name: 'OpenCode',
        presetId: 'opencode',
        currentProviderId: 'ap-local-shared',
        enabled: true,
        defaultModel: { kind: 'native-default' }
      })
      .run()
    dbh.db
      .insert(agentProviderBindingTable)
      .values([
        {
          agentId: 'agent-base-local',
          runtimeId: 'rt-local-shared',
          enabled: true,
          model: { kind: 'native-default' }
        },
        {
          agentId: 'agent-custom-local',
          runtimeId: 'rt-local-shared',
          enabled: true,
          model: { kind: 'native-default' }
        }
      ])
      .run()

    const baseRow = redactionAuditService.recordRequestAudit({
      ...sample(now - 2000),
      requestId: 'req-base-local',
      sessionId: 'sess-base',
      sourceType: 'agent',
      sourceName: 'OpenCode',
      sourceAgentId: 'agent-base-local'
    })
    const customRow = redactionAuditService.recordRequestAudit({
      ...sample(now - 1000),
      requestId: 'req-custom-local',
      sessionId: 'sess-custom',
      sourceType: 'agent',
      sourceName: 'Custom Profile',
      sourceAgentId: 'agent-custom-local'
    })

    const listed = redactionAuditService.listRequests()
    expect(listed.find((row) => row.id === baseRow.id)?.sourceAgentAvatar).toBeUndefined()
    expect(listed.find((row) => row.id === baseRow.id)?.sourceAgentPresetId).toBe('opencode')
    expect(listed.find((row) => row.id === customRow.id)).toMatchObject({
      sourceAgentAvatar: 'cherry-ip:fox:emerald',
      sourceAgentPresetId: 'opencode'
    })

    // Uploaded image takes precedence for custom local profiles as well.
    dbh.db
      .insert(fileEntryTable)
      .values({
        id: 'file-custom-local',
        origin: 'internal',
        name: 'custom',
        ext: 'webp',
        size: 128,
        cleanupPolicy: 'manual'
      })
      .run()
    dbh.db
      .insert(agentAvatarFileRefTable)
      .values({
        id: 'ref-custom-local',
        fileEntryId: 'file-custom-local',
        sourceId: 'agent-custom-local'
      })
      .run()
    expect(redactionAuditService.getRequestDetail(customRow.id)?.request.sourceAgentAvatar).toBe(
      application.get('FileManager').getUrl('file-custom-local')
    )
  })
})
