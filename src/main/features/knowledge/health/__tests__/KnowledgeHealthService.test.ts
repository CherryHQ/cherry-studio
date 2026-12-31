import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
    service = new KnowledgeHealthService()
  })

  afterEach(() => {
    rmSync(dirs.base, { recursive: true, force: true })
  })

  it('scans successfully via the read-only inspection path without touching getIndexStore', () => {
    const { report } = service.scan('kb-1')

    expect(vectorStore.getIndexStore).not.toHaveBeenCalled()
    expect(report.findings).toEqual([])
    expect(existsSync(join(dirs.base, 'kb-1', '.cherry', 'health.json'))).toBe(true)
  })

  it('passes read-only duplicate groups through to the scan findings', () => {
    vectorStore.listDuplicateContentGroupsReadOnly.mockReturnValue([
      {
        contentHash: 'h1',
        materials: [
          { materialId: 'm1', relativePath: 'a.md' },
          { materialId: 'm2', relativePath: 'b.md' }
        ]
      }
    ])

    const { report } = service.scan('kb-1')

    expect(report.findings.map((f) => f.kind)).toContain('duplicate_content')
  })

  it('propagates a duplicate-query failure and keeps the previous report file untouched', () => {
    service.scan('kb-1')
    const reportPath = join(dirs.base, 'kb-1', '.cherry', 'health.json')
    const before = readFileSync(reportPath, 'utf8')

    vectorStore.listDuplicateContentGroupsReadOnly.mockImplementation(() => {
      throw new Error('SQLITE_BUSY')
    })

    expect(() => service.scan('kb-1')).toThrow('SQLITE_BUSY')
    // The partial scan must not replace the baseline: an empty duplicate list persisted
    // here would later resurface every existing duplicate as "new" (review F5).
    expect(readFileSync(reportPath, 'utf8')).toEqual(before)
  })
})
