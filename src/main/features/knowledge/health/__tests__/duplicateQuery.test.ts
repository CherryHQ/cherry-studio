import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  type BetterSqlite3Driver,
  openBetterSqlite3IndexDriver
} from '../../pipeline/vectorstore/indexStore/BetterSqlite3Driver'
import { betterSqlite3VectorIndex } from '../../pipeline/vectorstore/indexStore/BetterSqlite3VectorIndex'
import { KnowledgeIndexStore } from '../../pipeline/vectorstore/indexStore/KnowledgeIndexStore'
import { createKnowledgeIndexSchema } from '../../pipeline/vectorstore/indexStore/schema'

describe('KnowledgeIndexStore duplicate content query', () => {
  let tempDir: string
  let driver: BetterSqlite3Driver
  let store: KnowledgeIndexStore

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cs-knowledge-health-'))
    driver = openBetterSqlite3IndexDriver(join(tempDir, 'index.sqlite'))
    createKnowledgeIndexSchema(driver)
    store = new KnowledgeIndexStore(driver, betterSqlite3VectorIndex)
  })

  afterEach(() => {
    store.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  const put = (materialId: string, relativePath: string, text: string) =>
    store.rebuildMaterial(materialId, {
      material: { relativePath },
      content: { text },
      units: [{ unitType: 'chunk', unitIndex: 0, charStart: 0, charEnd: text.length }],
      usesEmbeddings: false,
      embeddings: []
    })

  it('groups materials sharing a content hash and skips unique ones', () => {
    put('m1', 'a.md', 'same body')
    put('m2', 'copy.md', 'same body')
    put('m3', 'unique.md', 'other body')

    const groups = store.listDuplicateContentGroups()

    expect(groups).toHaveLength(1)
    expect(groups[0].materials.map((m) => m.relativePath).sort()).toEqual(['a.md', 'copy.md'])
    expect(groups[0].contentHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('returns nothing for an unindexed base', () => {
    expect(store.listDuplicateContentGroups()).toEqual([])
  })

  it('is read-only: repeated queries leave the logical index state identical', () => {
    put('m1', 'a.md', 'same body')
    put('m2', 'copy.md', 'same body')
    const countsBefore = store.describeIndexCounts()
    const first = store.listDuplicateContentGroups()

    const second = store.listDuplicateContentGroups()

    // The promise is about knowledge content, not sqlite page bytes: material/unit/embedding
    // counts and the duplicate result set are what a mutation would move.
    expect(second).toEqual(first)
    expect(store.describeIndexCounts()).toEqual(countsBefore)
    expect(store.listExistingEmbeddingHashes(['nonexistent'])).toEqual(new Set())
  })
})
