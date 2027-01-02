import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { KeyedMutex } from '@shared/utils/async'

const { getMock, getByIdMock, getItemsByBaseIdMock, dirs } = vi.hoisted(() => ({
  getMock: vi.fn(),
  getByIdMock: vi.fn(),
  getItemsByBaseIdMock: vi.fn(),
  dirs: { base: '' }
}))

vi.mock('@application', () => ({ application: { get: getMock } }))
vi.mock('@data/services/KnowledgeBaseService', () => ({ knowledgeBaseService: { getById: getByIdMock } }))
vi.mock('@data/services/KnowledgeItemService', () => ({
  knowledgeItemService: { getItemsByBaseId: getItemsByBaseIdMock }
}))
vi.mock('@main/features/knowledge/pathStorage', () => ({
  getKnowledgeBaseDir: (baseId: string) => join(dirs.base, baseId),
  getKnowledgeMaterialDir: (baseId: string) => join(dirs.base, baseId, 'materials')
}))
vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }
}))

const { KnowledgeHealthService } = await import('../KnowledgeHealthService')

const BASE = { id: 'kb-1', name: 'KB' }

const leaf = (id: string, over: Record<string, unknown> = {}) => ({ id, type: 'note', status: 'completed', ...over })

describe('KnowledgeHealthService scan wiring (PR #31422 review F1/F5)', () => {
  let service: InstanceType<typeof KnowledgeHealthService>
  let locks: KeyedMutex
  let vectorStore: {
    getIndexStore: ReturnType<typeof vi.fn>
    listDuplicateContentGroupsReadOnly: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    vi.clearAllMocks()
    dirs.base = mkdtempSync(join(tmpdir(), 'cs-knowledge-health-svc-'))
    getByIdMock.mockReturnValue(BASE)
    getItemsByBaseIdMock.mockReturnValue([leaf('m1'), leaf('m2')])
    // getIndexStore must never be reached by a scan: a cache miss there runs the writable
    // schema initialization, which resets an old-version index (review F1).
    vectorStore = {
      getIndexStore: vi.fn(() => {
        throw new Error('scan must not enter the writable store-init path')
      }),
      listDuplicateContentGroupsReadOnly: vi.fn().mockReturnValue(undefined)
    }
    getMock.mockReturnValue(vectorStore)
    locks = new KeyedMutex()
    service = new KnowledgeHealthService(locks)
  })

  afterEach(() => {
    rmSync(dirs.base, { recursive: true, force: true })
  })

  it('scans successfully via the read-only inspection path without touching getIndexStore', async () => {
    const { report } = await service.scan('kb-1')

    expect(vectorStore.getIndexStore).not.toHaveBeenCalled()
    expect(report.findings).toEqual([])
    expect(existsSync(join(dirs.base, 'kb-1', '.cherry', 'health.json'))).toBe(true)
  })

  it('passes read-only duplicate groups through to the scan findings', async () => {
    vectorStore.listDuplicateContentGroupsReadOnly.mockReturnValue([
      {
        contentHash: 'h1',
        materials: [
          { materialId: 'm1', relativePath: 'a.md' },
          { materialId: 'm2', relativePath: 'b.md' }
        ]
      }
    ])

    const { report } = await service.scan('kb-1')

    expect(report.findings.map((f) => f.kind)).toContain('duplicate_content')
  })

  it('propagates a duplicate-query failure and keeps the previous report file untouched', async () => {
    await service.scan('kb-1')
    const reportPath = join(dirs.base, 'kb-1', '.cherry', 'health.json')
    const before = readFileSync(reportPath, 'utf8')

    vectorStore.listDuplicateContentGroupsReadOnly.mockImplementation(() => {
      throw new Error('SQLITE_BUSY')
    })

    await expect(service.scan('kb-1')).rejects.toThrow('SQLITE_BUSY')
    // The partial scan must not replace the baseline: an empty duplicate list persisted
    // here would later resurface every existing duplicate as "new" (review F5).
    expect(readFileSync(reportPath, 'utf8')).toEqual(before)
  })

  // PR #31422 review round 2 (finding 1, blocking): the baseline write must serialize with
  // same-base mutations — a scan landing between vector removal and item-row deletion
  // would persist an intermediate state as the next baseline.
  it('waits for the base mutation lock before collecting or persisting the report', async () => {
    const release = await locks.acquire('kb-1')
    const reportPath = join(dirs.base, 'kb-1', '.cherry', 'health.json')
    let done = false
    const scanning = service.scan('kb-1').then((result) => {
      done = true
      return result
    })

    await Promise.resolve()
    expect(done).toBe(false)
    expect(existsSync(reportPath)).toBe(false)

    release()
    await scanning
    expect(done).toBe(true)
    expect(existsSync(reportPath)).toBe(true)
  })
})
