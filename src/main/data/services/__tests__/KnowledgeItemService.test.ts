import { setupTestDatabase } from '@test-helpers/db'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'

import { knowledgeBaseTable, knowledgeItemTable } from '@data/db/schemas/knowledge'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { KnowledgeItemService } from '@data/services/KnowledgeItemService'
import { generateOrderKeyBetween } from '@data/services/utils/orderKey'
import { ErrorCode } from '@shared/data/api/errors'
import type { CreateKnowledgeItemDto } from '@shared/data/types/knowledge'
import { createUniqueModelId } from '@shared/data/types/model'
import type { PosixRelativeFilePath } from '@shared/utils/file'

const KNOWLEDGE_BASE_ID = '11111111-1111-4111-8111-111111111111'
const itemId = (sequence: string) => `0198f3f2-${sequence}-7abc-8def-123456789abc`
const DIR_A_ID = itemId('7d1a')
const DIR_B_ID = itemId('7d1b')
const NOTE_1_ID = itemId('7d1c')
const ITEM_1_ID = itemId('7d1d')
const ITEM_2_ID = itemId('7d1e')
const ROOT_1_ID = itemId('7d1f')
const ROOT_2_ID = itemId('7d20')
const CHILD_1_ID = itemId('7d21')
const NOTE_A_ID = itemId('7d22')
const VISIBLE_NOTE_ID = itemId('7d23')
const DELETING_NOTE_ID = itemId('7d24')
const NOTE_OWNER_ID = itemId('7d26')
const DIR_CHILD_ID = itemId('7d30')
const DIR_ROOT_ID = itemId('7d31')
const FILE_CHILD_ID = itemId('7d40')
const NOTE_GRANDCHILD_ID = itemId('7d41')
const NOTE_ROOT_ID = itemId('7d42')
const DIR_OWNER_ID = itemId('7d45')
const CHILD_A_ID = itemId('7d46')
const CHILD_B_ID = itemId('7d47')
const OTHER_ITEM_ID = itemId('7d50')
const COMPLETED_CHILD_ID = itemId('7d52')
const DELETING_CHILD_ID = itemId('7d53')
const FILE_A_ID = itemId('7d60')
const FILE_B_ID = itemId('7d61')
const FILE_GRANDCHILD_ID = itemId('7d62')

describe('KnowledgeItemService', () => {
  const dbh = setupTestDatabase()
  let service: KnowledgeItemService

  beforeEach(async () => {
    service = new KnowledgeItemService()
    await dbh.db.insert(userProviderTable).values({
      providerId: 'openai',
      name: 'OpenAI',
      orderKey: generateOrderKeyBetween(null, null)
    })
    await dbh.db.insert(userModelTable).values({
      id: createUniqueModelId('openai', 'text-embedding-3-large'),
      providerId: 'openai',
      modelId: 'text-embedding-3-large',
      presetModelId: 'text-embedding-3-large',
      name: 'text-embedding-3-large',
      isEnabled: true,
      isHidden: false,
      orderKey: generateOrderKeyBetween(null, null)
    })
    await dbh.db.insert(knowledgeBaseTable).values({
      orderKey: 'a0',
      id: KNOWLEDGE_BASE_ID,
      name: 'KB',
      dimensions: 1024,
      embeddingModelId: createUniqueModelId('openai', 'text-embedding-3-large'),
      status: 'completed',
      error: null,
      chunkSize: 1024,
      chunkOverlap: 200
    })
  })

  describe('opt-in URL crawl ownership', () => {
    const addOwner = (crawl = true) =>
      service.createActive(KNOWLEDGE_BASE_ID, {
        type: 'url',
        data: { source: 'https://example.com/root', url: 'https://example.com/root', crawl }
      })
    it('retains an explicitly selected URL child for refresh but not owner-only refresh or delete', () => {
      const root = addOwner()
      const [child] = service.prepareUrlCrawl(KNOWLEDGE_BASE_ID, root.id, ['https://example.com/child'])
      expect(
        service.getOutermostSelectedItemIds(KNOWLEDGE_BASE_ID, [root.id, child.id], { preserveUrlChildren: true })
      ).toEqual([root.id, child.id])
      expect(service.getOutermostSelectedItemIds(KNOWLEDGE_BASE_ID, [root.id], { preserveUrlChildren: true })).toEqual([
        root.id
      ])
      expect(service.getOutermostSelectedItemIds(KNOWLEDGE_BASE_ID, [root.id, child.id])).toEqual([root.id])
    })
    it('rolls back interrupted child failure if owner reconciliation cannot commit', () => {
      const root = addOwner()
      const [child] = service.prepareUrlCrawl(KNOWLEDGE_BASE_ID, root.id, ['https://example.com/child'])
      dbh.sqlite.exec(
        `CREATE TRIGGER fail_url_rollup BEFORE UPDATE OF data ON knowledge_item WHEN OLD.id = '${root.id}' BEGIN SELECT RAISE(ABORT, 'injected recovery interruption'); END`
      )
      try {
        expect(() => service.failInterruptedItems('Interrupted')).toThrow(/injected recovery interruption/)
        expect(service.getById(child.id).status).toBe('processing')
      } finally {
        dbh.sqlite.exec('DROP TRIGGER fail_url_rollup')
      }
      service.failInterruptedItems('Interrupted')
      expect(service.getById(root.id)).toMatchObject({ data: { crawlProgress: { active: 0, failed: 1 } } })
    })
    it('atomically creates only 19 deduplicated same-origin children and expands only once', () => {
      const root = addOwner()
      const urls = [
        'https://example.com/root#self',
        'https://other.example/skip',
        ...Array.from({ length: 40 }, (_, i) => `https://example.com/${i}`)
      ]
      const children = service.prepareUrlCrawl(KNOWLEDGE_BASE_ID, root.id, urls)
      expect(children).toHaveLength(19)
      expect(children.every((child) => child.groupId === root.id && child.type === 'url' && !child.data.crawl)).toBe(
        true
      )
      expect(service.prepareUrlCrawl(KNOWLEDGE_BASE_ID, root.id, urls)).toEqual([])
      expect(service.getSubtreeItems(KNOWLEDGE_BASE_ID, [root.id], { includeRoots: true })).toHaveLength(20)
      expect(service.getById(root.id)).toMatchObject({
        data: { crawlExpanded: true, crawlProgress: { total: 19, active: 19, completed: 0, failed: 0 } }
      })
      expect(() =>
        service.createActive(KNOWLEDGE_BASE_ID, {
          groupId: root.id,
          type: 'url',
          data: { source: 'https://example.com/overflow', url: 'https://example.com/overflow' }
        })
      ).toThrow()
    })
    it('includes pre-existing owned children in deduplication and the global upload cap', () => {
      const root = addOwner()
      service.createActive(KNOWLEDGE_BASE_ID, {
        type: 'url',
        groupId: root.id,
        data: { source: 'https://example.com/0', url: 'https://example.com/0' }
      })
      expect(
        service.prepareUrlCrawl(
          KNOWLEDGE_BASE_ID,
          root.id,
          Array.from({ length: 40 }, (_, i) => `https://example.com/${i}`)
        )
      ).toHaveLength(18)
      expect(service.getSubtreeItems(KNOWLEDGE_BASE_ID, [root.id], { includeRoots: true })).toHaveLength(20)
    })
    it('keeps directory ancestors active for pending crawl descendants without changing the URL outcome', async () => {
      const directory = await seedItem({ type: 'directory', data: { source: '/docs' }, status: 'completed' })
      const root = service.createActive(KNOWLEDGE_BASE_ID, {
        type: 'url',
        groupId: directory.id,
        data: { source: 'https://example.com/root', url: 'https://example.com/root', crawl: true }
      })
      const [child] = service.prepareUrlCrawl(KNOWLEDGE_BASE_ID, root.id, ['https://example.com/child'])
      service.updateStatus(root.id, 'completed')
      expect(service.getById(directory.id).status).toBe('processing')
      service.updateStatus(child.id, 'failed', { error: 'unavailable' })
      expect(service.getById(root.id).status).toBe('completed')
      expect(service.getById(directory.id).status).toBe('failed')
      service.deleteItemsByIds(KNOWLEDGE_BASE_ID, [child.id])
      expect(service.getById(directory.id).status).toBe('completed')
    })
    it('rolls back all children and the expansion marker on a mid-expansion error', () => {
      const root = addOwner()
      expect(() =>
        service.prepareUrlCrawl(KNOWLEDGE_BASE_ID, root.id, ['https://example.com/first', 'not a URL'])
      ).toThrow()
      expect(service.getSubtreeItems(KNOWLEDGE_BASE_ID, [root.id])).toEqual([])
      expect(service.getById(root.id).data).not.toHaveProperty('crawlExpanded')
      expect(service.prepareUrlCrawl(KNOWLEDGE_BASE_ID, root.id, ['https://example.com/first'])).toHaveLength(1)
    })
    it('reconciles child status and removal without replacing the root indexing outcome', () => {
      const root = addOwner()
      const children = service.prepareUrlCrawl(KNOWLEDGE_BASE_ID, root.id, [
        'https://example.com/a',
        'https://example.com/b'
      ])
      service.updateStatus(root.id, 'completed')
      service.updateStatus(children[0].id, 'failed', { error: 'website unavailable' })
      service.updateStatus(children[1].id, 'completed')
      expect(service.getById(root.id)).toMatchObject({
        status: 'completed',
        error: null,
        data: { crawlProgress: { total: 2, active: 0, completed: 1, failed: 1 } }
      })
      service.deleteItemsByIds(KNOWLEDGE_BASE_ID, [children[0].id])
      expect(service.getById(root.id)).toMatchObject({
        status: 'completed',
        data: { crawlProgress: { total: 1, active: 0, completed: 1, failed: 0 } }
      })
    })
    it('rejects cross-base, cross-origin, recursive, duplicate, and self children', () => {
      const root = addOwner()
      const child = {
        groupId: root.id,
        type: 'url' as const,
        data: { source: 'https://example.com/a', url: 'https://example.com/a' }
      }
      expect(() => service.createActive('another-base', child)).toThrow()
      expect(() =>
        service.createActive(KNOWLEDGE_BASE_ID, { ...child, data: { ...child.data, url: 'https://other.example/a' } })
      ).toThrow()
      expect(() =>
        service.createActive(KNOWLEDGE_BASE_ID, { ...child, data: { ...child.data, crawl: true } })
      ).toThrow()
      expect(() =>
        service.createActive(KNOWLEDGE_BASE_ID, {
          ...child,
          data: { ...child.data, url: 'https://example.com/root#self' }
        })
      ).toThrow()
      service.createActive(KNOWLEDGE_BASE_ID, child)
      expect(() =>
        service.createActive(KNOWLEDGE_BASE_ID, {
          ...child,
          data: { ...child.data, url: 'https://example.com:443/a#duplicate' }
        })
      ).toThrow()
      expect(() => service.prepareUrlCrawl('another-base', root.id, [])).toThrow()
    })
    it('rejects non-opt-in and deleting URL owners without creating work', () => {
      const plain = addOwner(false)
      expect(() => service.prepareUrlCrawl(KNOWLEDGE_BASE_ID, plain.id, ['https://example.com/a'])).toThrow()
      const root = addOwner()
      service.updateStatus(root.id, 'deleting')
      expect(() => service.prepareUrlCrawl(KNOWLEDGE_BASE_ID, root.id, ['https://example.com/a'])).toThrow()
      expect(() =>
        service.createActive(KNOWLEDGE_BASE_ID, {
          groupId: root.id,
          type: 'url',
          data: { source: 'https://example.com/a', url: 'https://example.com/a' }
        })
      ).toThrow()
      expect(service.getSubtreeItems(KNOWLEDGE_BASE_ID, [root.id])).toEqual([])
    })
  })

  it('keeps a website name in its persisted JSON across a service reload', () => {
    const item = service.createActive(KNOWLEDGE_BASE_ID, {
      type: 'url',
      data: { source: 'https://example.com', url: 'https://example.com', name: 'Research notes' }
    })
    service.updateSnapshotRelativePath(item.id, 'url', 'Research notes.md')
    expect(new KnowledgeItemService().getById(item.id).data).toEqual({
      source: 'https://example.com',
      url: 'https://example.com',
      name: 'Research notes',
      relativePath: 'Research notes.md'
    })
  })

  async function seedItem(overrides: Partial<typeof knowledgeItemTable.$inferInsert> = {}) {
    const values: typeof knowledgeItemTable.$inferInsert = {
      baseId: KNOWLEDGE_BASE_ID,
      groupId: null,
      type: 'note',
      data: { source: 'seed-note', content: 'hello world' },
      status: 'processing',
      error: null,
      ...overrides
    }
    const [inserted] = await dbh.db.insert(knowledgeItemTable).values(values).returning()
    return inserted
  }

  function createFileItemData(id: string) {
    const slug = id.slice(0, 8)
    return {
      source: `/docs/${slug}.md`,
      relativePath: `${slug}.md` as PosixRelativeFilePath
    }
  }

  describe('list', () => {
    it('returns items for a knowledge base', async () => {
      await seedItem()

      const result = service.list(KNOWLEDGE_BASE_ID, { limit: 20 })

      expect(result.total).toBe(1)
      expect(result.nextCursor).toBeUndefined()
      expect(result.items[0]).toMatchObject({
        baseId: KNOWLEDGE_BASE_ID,
        type: 'note',
        data: { content: 'hello world' }
      })
    })

    it('paginates with a cursor across pages without overlap', async () => {
      await seedItem({ id: ITEM_1_ID, createdAt: 3000, data: { source: 'c', content: 'c' } })
      await seedItem({ id: ITEM_2_ID, createdAt: 2000, data: { source: 'b', content: 'b' } })
      await seedItem({ id: NOTE_1_ID, createdAt: 1000, data: { source: 'a', content: 'a' } })

      const first = service.list(KNOWLEDGE_BASE_ID, { limit: 2 })

      expect(first.total).toBe(3)
      // Newest first: createdAt DESC.
      expect(first.items.map((item) => item.id)).toEqual([ITEM_1_ID, ITEM_2_ID])
      expect(first.nextCursor).toBeDefined()

      const second = service.list(KNOWLEDGE_BASE_ID, { limit: 2, cursor: first.nextCursor })

      expect(second.total).toBe(3)
      expect(second.items.map((item) => item.id)).toEqual([NOTE_1_ID])
      expect(second.nextCursor).toBeUndefined()
    })

    it('lists directories before files across page boundaries', async () => {
      await seedItem({
        id: DIR_A_ID,
        type: 'directory',
        createdAt: 1000,
        data: { source: '/older-directory' }
      })
      await seedItem({
        id: DIR_B_ID,
        type: 'directory',
        createdAt: 2000,
        data: { source: '/newer-directory' }
      })
      await seedItem({ id: ITEM_1_ID, type: 'file', createdAt: 4000, data: createFileItemData(ITEM_1_ID) })
      await seedItem({ id: ITEM_2_ID, type: 'file', createdAt: 3000, data: createFileItemData(ITEM_2_ID) })

      const first = service.list(KNOWLEDGE_BASE_ID, { limit: 2 })
      const second = service.list(KNOWLEDGE_BASE_ID, { limit: 2, cursor: first.nextCursor })

      expect(first.items.map((item) => item.id)).toEqual([DIR_B_ID, DIR_A_ID])
      expect(second.items.map((item) => item.id)).toEqual([ITEM_1_ID, ITEM_2_ID])
      expect(second.nextCursor).toBeUndefined()
    })

    it('tiebreaks rows sharing a createdAt by id without overlap or gaps', async () => {
      // All four share a createdAt, so only the `id ASC` tiebreaker separates them — and the
      // page boundary lands *inside* that equal-createdAt run. `createdAt = Date.now()` makes
      // millisecond collisions common, so this is exactly where a wrong keyset duplicates or
      // skips a row. A small limit forces several boundaries through the tied run.
      const ids = [itemId('7d70'), itemId('7d71'), itemId('7d72'), itemId('7d73')]
      for (const id of ids) {
        await seedItem({ id, createdAt: 5000, data: { source: id, content: id } })
      }

      const seen: string[] = []
      const pageSizes: number[] = []
      let lastNextCursor: string | undefined
      let cursor: string | undefined
      for (let guard = 0; guard < 10; guard++) {
        const page = service.list(KNOWLEDGE_BASE_ID, { limit: 2, cursor })
        expect(page.total).toBe(4)
        seen.push(...page.items.map((item) => item.id))
        pageSizes.push(page.items.length)
        lastNextCursor = page.nextCursor
        if (!page.nextCursor) break
        cursor = page.nextCursor
      }

      // Exactly once each: no overlap (a cursor re-emitting a row) and no gap (a cursor
      // skipping one). Within an equal createdAt the order is id ASC.
      expect(seen).toEqual([...ids].sort())
      // The 4 rows divide evenly into pages of `limit` (2), so the final page holds exactly `limit`
      // rows yet must still report no next cursor — the limit+1 probe finds no row past the boundary.
      expect(pageSizes).toEqual([2, 2])
      expect(lastNextCursor).toBeUndefined()
    })

    it('falls back to the first page when the cursor is malformed', async () => {
      await seedItem({ id: ITEM_1_ID, createdAt: 2000, data: { source: 'b', content: 'b' } })
      await seedItem({ id: ITEM_2_ID, createdAt: 1000, data: { source: 'a', content: 'a' } })

      const result = service.list(KNOWLEDGE_BASE_ID, { limit: 20, cursor: 'not-a-valid-cursor' })

      expect(result.items.map((item) => item.id)).toEqual([ITEM_1_ID, ITEM_2_ID])
    })

    it('filters items by type and group', async () => {
      await seedItem({ id: DIR_A_ID, type: 'directory', data: { source: '/a' } })
      await seedItem({ id: DIR_B_ID, type: 'directory', data: { source: '/b' } })
      await seedItem({ id: NOTE_1_ID, type: 'note', groupId: DIR_A_ID, data: { source: NOTE_1_ID, content: 'n1' } })

      const directories = service.list(KNOWLEDGE_BASE_ID, { limit: 20, type: 'directory' })
      const grouped = service.list(KNOWLEDGE_BASE_ID, { limit: 20, groupId: DIR_A_ID })

      expect(directories.items.map((item) => item.id).sort()).toEqual([DIR_A_ID, DIR_B_ID])
      expect(grouped.items.map((item) => item.id)).toEqual([NOTE_1_ID])
    })

    it('filters root items when groupId is null', async () => {
      await seedItem({ id: DIR_A_ID, type: 'directory', data: { source: '/a' } })
      await seedItem({ id: NOTE_ROOT_ID, type: 'note', data: { source: 'root', content: 'root' } })
      await seedItem({ id: NOTE_1_ID, type: 'note', groupId: DIR_A_ID, data: { source: 'child', content: 'child' } })

      const result = service.list(KNOWLEDGE_BASE_ID, { limit: 20, groupId: null })

      expect(result.total).toBe(2)
      expect(result.items.map((item) => item.id).sort()).toEqual([DIR_A_ID, NOTE_ROOT_ID])
    })

    it('hides deleting items', async () => {
      await seedItem({ id: VISIBLE_NOTE_ID, data: { source: 'visible', content: 'visible' } })
      await seedItem({ id: DELETING_NOTE_ID, data: { source: 'deleting', content: 'deleting' }, status: 'deleting' })

      const result = service.list(KNOWLEDGE_BASE_ID, { limit: 20 })

      expect(result.total).toBe(1)
      expect(result.items.map((item) => item.id)).toEqual([VISIBLE_NOTE_ID])
    })
  })

  describe('getItemsByBaseId', () => {
    it('returns items in creation order for a knowledge base', async () => {
      await seedItem({
        id: ITEM_2_ID,
        data: { source: ITEM_2_ID, content: 'item 2' },
        createdAt: 20,
        updatedAt: 20
      })
      await seedItem({
        id: ITEM_1_ID,
        data: { source: ITEM_1_ID, content: 'item 1' },
        createdAt: 10,
        updatedAt: 10
      })

      const result = service.getItemsByBaseId(KNOWLEDGE_BASE_ID)

      expect(result.map((item) => item.id)).toEqual([ITEM_1_ID, ITEM_2_ID])
      expect(result[0]).toMatchObject({
        id: ITEM_1_ID,
        baseId: KNOWLEDGE_BASE_ID,
        groupId: null,
        type: 'note',
        data: { source: ITEM_1_ID, content: 'item 1' },
        status: 'processing',
        error: null
      })
    })

    it('filters root items when groupId is null', async () => {
      await seedItem({
        id: ROOT_2_ID,
        data: { source: ROOT_2_ID, content: 'root 2' },
        createdAt: 20,
        updatedAt: 20
      })
      await seedItem({
        id: ROOT_1_ID,
        data: { source: ROOT_1_ID, content: 'root 1' },
        createdAt: 10,
        updatedAt: 10
      })
      await seedItem({
        id: CHILD_1_ID,
        groupId: ROOT_1_ID,
        data: { source: CHILD_1_ID, content: 'child 1' },
        createdAt: 15,
        updatedAt: 15
      })

      const result = service.getItemsByBaseId(KNOWLEDGE_BASE_ID, { groupId: null })

      expect(result.map((item) => item.id)).toEqual([ROOT_1_ID, ROOT_2_ID])
    })

    it('returns root items through the explicit root helper', async () => {
      await seedItem({ id: ROOT_1_ID, data: { source: ROOT_1_ID, content: 'root 1' } })
      await seedItem({ id: CHILD_1_ID, groupId: ROOT_1_ID, data: { source: CHILD_1_ID, content: 'child 1' } })

      const result = service.getRootItemsByBaseId(KNOWLEDGE_BASE_ID)

      expect(result.map((item) => item.id)).toEqual([ROOT_1_ID])
    })

    it('collapses selected descendants to their outermost selected roots', async () => {
      await seedItem({ id: DIR_A_ID, type: 'directory', data: { source: '/a' } })
      await seedItem({ id: NOTE_A_ID, groupId: DIR_A_ID, data: { source: 'a', content: 'a' } })
      await seedItem({ id: NOTE_ROOT_ID, data: { source: 'root', content: 'root' } })

      const result = service.getOutermostSelectedItemIds(KNOWLEDGE_BASE_ID, [
        DIR_A_ID,
        NOTE_A_ID,
        NOTE_ROOT_ID,
        DIR_A_ID
      ])

      expect(result).toEqual([DIR_A_ID, NOTE_ROOT_ID])
    })

    it('drops a selected item whose selected ancestor is more than one level up', async () => {
      await seedItem({ id: DIR_ROOT_ID, type: 'directory', data: { source: '/root' } })
      await seedItem({ id: DIR_CHILD_ID, type: 'directory', groupId: DIR_ROOT_ID, data: { source: '/root/child' } })
      await seedItem({
        id: NOTE_GRANDCHILD_ID,
        groupId: DIR_CHILD_ID,
        data: { source: 'grandchild', content: 'grandchild' }
      })

      const result = service.getOutermostSelectedItemIds(KNOWLEDGE_BASE_ID, [NOTE_GRANDCHILD_ID, DIR_ROOT_ID])

      expect(result).toEqual([DIR_ROOT_ID])
    })

    it('throws NotFound when a selected item does not exist', async () => {
      await seedItem({ id: NOTE_ROOT_ID, data: { source: 'root', content: 'root' } })

      expect(() => service.getOutermostSelectedItemIds(KNOWLEDGE_BASE_ID, [NOTE_ROOT_ID, 'missing'])).toThrow(
        expect.objectContaining({ code: ErrorCode.NOT_FOUND, status: 404 })
      )
    })

    it('rejects a selected item that belongs to another base', async () => {
      await dbh.db.insert(knowledgeBaseTable).values({
        orderKey: 'a1',
        id: 'kb-2',
        name: 'KB 2',
        dimensions: 1024,
        embeddingModelId: createUniqueModelId('openai', 'text-embedding-3-large'),
        status: 'completed',
        error: null,
        chunkSize: 1024,
        chunkOverlap: 200
      })
      await seedItem({ id: NOTE_ROOT_ID, data: { source: 'root', content: 'root' } })
      await seedItem({ id: OTHER_ITEM_ID, baseId: 'kb-2', data: { source: 'other', content: 'other' } })

      expect(() => service.getOutermostSelectedItemIds(KNOWLEDGE_BASE_ID, [NOTE_ROOT_ID, OTHER_ITEM_ID])).toThrow(
        `Knowledge item '${OTHER_ITEM_ID}' does not belong to base '${KNOWLEDGE_BASE_ID}'`
      )
    })

    it('returns all 32,767 selected roots in input order', async () => {
      const selectedIds = Array.from({ length: 32_767 }, (_, index) =>
        itemId((32_767 - index).toString(16).padStart(4, '0'))
      )
      for (let start = 0; start < selectedIds.length; start += 500) {
        await dbh.db.insert(knowledgeItemTable).values(
          selectedIds.slice(start, start + 500).map((id) => ({
            id,
            baseId: KNOWLEDGE_BASE_ID,
            type: 'note' as const,
            data: { source: id, content: id },
            status: 'completed' as const
          }))
        )
      }

      expect(service.getOutermostSelectedItemIds(KNOWLEDGE_BASE_ID, selectedIds)).toEqual(selectedIds)
    })

    it('filters items by group id', async () => {
      await seedItem({ id: DIR_A_ID, type: 'directory', data: { source: '/a' } })
      await seedItem({ id: NOTE_A_ID, groupId: DIR_A_ID, data: { source: 'a', content: 'a' } })
      await seedItem({ id: NOTE_ROOT_ID, data: { source: 'root', content: 'root' } })

      const result = service.getItemsByBaseId(KNOWLEDGE_BASE_ID, { groupId: DIR_A_ID })

      expect(result.map((item) => item.id)).toEqual([NOTE_A_ID])
    })

    it('hides deleting items', async () => {
      await seedItem({ id: VISIBLE_NOTE_ID, data: { source: 'visible', content: 'visible' } })
      await seedItem({ id: DELETING_NOTE_ID, data: { source: 'deleting', content: 'deleting' }, status: 'deleting' })

      const result = service.getItemsByBaseId(KNOWLEDGE_BASE_ID)

      expect(result.map((item) => item.id)).toEqual([VISIBLE_NOTE_ID])
    })

    it('includes deleting items when asked', async () => {
      await seedItem({ id: VISIBLE_NOTE_ID, data: { source: 'visible', content: 'visible' } })
      await seedItem({ id: DELETING_NOTE_ID, data: { source: 'deleting', content: 'deleting' }, status: 'deleting' })

      const result = service.getItemsByBaseId(KNOWLEDGE_BASE_ID, { includeDeleting: true })

      expect(result.map((item) => item.id).sort()).toEqual([DELETING_NOTE_ID, VISIBLE_NOTE_ID].sort())
    })

    it('throws NotFound when listing items for a missing base', () => {
      let err: unknown
      try {
        service.getItemsByBaseId('missing')
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.NOT_FOUND,
        status: 404
      })
    })
  })

  describe('getDeletingRootGroups', () => {
    it('returns top-level deleting roots grouped by base', async () => {
      await seedItem({ id: 'deleting-root-note', data: { source: 'root', content: 'root' }, status: 'deleting' })
      await seedItem({
        id: 'deleting-dir',
        type: 'directory',
        data: { source: '/deleting-dir' },
        status: 'deleting'
      })
      await seedItem({
        id: 'deleting-child',
        groupId: 'deleting-dir',
        data: { source: 'child', content: 'child' },
        status: 'deleting'
      })
      await seedItem({
        id: 'visible-dir',
        type: 'directory',
        data: { source: '/visible-dir' },
        status: 'completed'
      })
      await seedItem({
        id: 'deleting-child-of-visible',
        groupId: 'visible-dir',
        data: { source: 'visible-child', content: 'visible child' },
        status: 'deleting'
      })

      await dbh.db.insert(knowledgeBaseTable).values({
        orderKey: 'a0',
        id: 'kb-2',
        name: 'KB 2',
        dimensions: 1024,
        embeddingModelId: createUniqueModelId('openai', 'text-embedding-3-large'),
        status: 'completed',
        error: null,
        chunkSize: 1024,
        chunkOverlap: 200
      })
      await seedItem({
        id: 'kb-2-deleting-root',
        baseId: 'kb-2',
        data: { source: 'kb2', content: 'kb2' },
        status: 'deleting'
      })

      expect(service.getDeletingRootGroups()).toEqual([
        {
          baseId: KNOWLEDGE_BASE_ID,
          rootItemIds: ['deleting-child-of-visible', 'deleting-dir', 'deleting-root-note']
        },
        {
          baseId: 'kb-2',
          rootItemIds: ['kb-2-deleting-root']
        }
      ])
    })
  })

  describe('failInterruptedItems', () => {
    const INTERRUPTED = 'Indexing interrupted; reindex to finish.'
    const PREPARING_DIR = itemId('7e00')
    const PROCESSING_DIR = itemId('7e01')
    const READING_LEAF = itemId('7e02')
    const EMBEDDING_LEAF = itemId('7e03')
    const PROCESSING_LEAF = itemId('7e04')
    const IDLE_LEAF = itemId('7e05')
    const COMPLETED_LEAF = itemId('7e06')
    const FAILED_LEAF = itemId('7e07')
    const DELETING_LEAF = itemId('7e08')

    it('marks every in-flight item (leaves and containers) failed, leaving terminal/idle/deleting untouched', async () => {
      // In-flight: a container mid-expansion, a container with an in-flight child, and standalone leaves.
      await seedItem({ id: PREPARING_DIR, type: 'directory', data: { source: '/p' }, status: 'preparing' })
      await seedItem({ id: PROCESSING_DIR, type: 'directory', data: { source: '/q' }, status: 'processing' })
      await seedItem({
        id: READING_LEAF,
        groupId: PROCESSING_DIR,
        data: { source: 'r', content: 'r' },
        status: 'reading'
      })
      await seedItem({ id: EMBEDDING_LEAF, data: { source: 'e', content: 'e' }, status: 'embedding' })
      await seedItem({ id: PROCESSING_LEAF, data: { source: 'p2', content: 'p2' }, status: 'processing' })

      // Untouched: not started, already terminal, or being deleted.
      await seedItem({ id: IDLE_LEAF, data: { source: 'i', content: 'i' }, status: 'idle' })
      await seedItem({ id: COMPLETED_LEAF, data: { source: 'c', content: 'c' }, status: 'completed' })
      await seedItem({ id: FAILED_LEAF, data: { source: 'f', content: 'f' }, status: 'failed', error: 'real failure' })
      await seedItem({ id: DELETING_LEAF, data: { source: 'd', content: 'd' }, status: 'deleting' })

      const count = service.failInterruptedItems(INTERRUPTED)
      expect(count).toBe(5)

      for (const id of [PREPARING_DIR, PROCESSING_DIR, READING_LEAF, EMBEDDING_LEAF, PROCESSING_LEAF]) {
        const item = service.getById(id)
        expect(item.status).toBe('failed')
        expect(item.error).toBe(INTERRUPTED)
      }

      expect(service.getById(IDLE_LEAF).status).toBe('idle')
      expect(service.getById(COMPLETED_LEAF).status).toBe('completed')
      const realFailure = service.getById(FAILED_LEAF)
      expect(realFailure.status).toBe('failed')
      expect(realFailure.error).toBe('real failure')
      expect(service.getById(DELETING_LEAF).status).toBe('deleting')
    })

    it('marks a file still waiting for its copy failed, so an interrupted copy is reindexable', async () => {
      const COPYING_FILE = itemId('7e09')
      await seedItem({
        id: COPYING_FILE,
        type: 'file',
        data: { source: '/docs/report.pdf', relativePath: 'report.pdf' as PosixRelativeFilePath },
        status: 'preparing'
      })

      expect(service.failInterruptedItems(INTERRUPTED)).toBe(1)
      expect(service.getById(COPYING_FILE)).toMatchObject({ status: 'failed', error: INTERRUPTED })
    })

    it('returns 0 when nothing is in flight', async () => {
      await seedItem({ id: COMPLETED_LEAF, data: { source: 'c', content: 'c' }, status: 'completed' })
      expect(service.failInterruptedItems(INTERRUPTED)).toBe(0)
    })

    it('rejects a blank failure reason', async () => {
      await seedItem({ id: EMBEDDING_LEAF, data: { source: 'e', content: 'e' }, status: 'embedding' })
      expect(() => service.failInterruptedItems('   ')).toThrow()
      expect(service.getById(EMBEDDING_LEAF).status).toBe('embedding')
    })
  })

  describe('create', () => {
    it('creates a directory item as preparing', async () => {
      const item: CreateKnowledgeItemDto = {
        type: 'directory',
        data: { source: '/tmp/files' }
      }

      const result = service.createActive(KNOWLEDGE_BASE_ID, item)

      expect(result).toMatchObject({
        baseId: KNOWLEDGE_BASE_ID,
        groupId: null,
        type: 'directory',
        status: 'preparing',
        error: null,
        data: item.data
      })
    })

    it('creates a file whose bytes are still owed as preparing, then lets it move on to processing', async () => {
      const item: CreateKnowledgeItemDto = {
        type: 'file',
        data: { source: '/docs/report.pdf', relativePath: 'report.pdf' as PosixRelativeFilePath }
      }

      const created = service.createActive(KNOWLEDGE_BASE_ID, item, { awaitingCopy: true })

      expect(created).toMatchObject({ type: 'file', status: 'preparing', error: null })
      expect(service.updateStatus(created.id, 'processing').status).toBe('processing')
    })

    it('still rejects preparing for a note, so only files and directories can wait in it', async () => {
      const item: CreateKnowledgeItemDto = { type: 'note', data: { source: 'note', content: 'note' } }

      expect(() => service.createActive(KNOWLEDGE_BASE_ID, item, { awaitingCopy: true })).toThrow(
        expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR })
      )
      expect(service.getItemsByBaseId(KNOWLEDGE_BASE_ID)).toEqual([])
    })

    it('creates a leaf item as processing', async () => {
      const item: CreateKnowledgeItemDto = {
        type: 'note',
        data: { source: 'note', content: 'note' }
      }

      const result = service.createActive(KNOWLEDGE_BASE_ID, item)

      expect(result).toMatchObject({
        baseId: KNOWLEDGE_BASE_ID,
        groupId: null,
        type: 'note',
        status: 'processing',
        error: null,
        data: item.data
      })
    })

    it('accepts a group owner in the same base', async () => {
      await seedItem({ id: DIR_A_ID, type: 'directory', data: { source: '/a' } })

      const result = service.createActive(KNOWLEDGE_BASE_ID, {
        groupId: DIR_A_ID,
        type: 'note',
        data: { source: 'new grouped note', content: 'new grouped note' }
      })

      expect(result).toMatchObject({
        baseId: KNOWLEDGE_BASE_ID,
        groupId: DIR_A_ID,
        type: 'note'
      })
    })

    it('rejects deleting group owners', async () => {
      await seedItem({
        id: DIR_A_ID,
        type: 'directory',
        data: { source: '/a' },
        status: 'deleting'
      })

      let err: unknown
      try {
        service.createActive(KNOWLEDGE_BASE_ID, {
          groupId: DIR_A_ID,
          type: 'note',
          data: { source: 'child note', content: 'child note' }
        })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
        details: {
          fieldErrors: {
            groupId: [`Knowledge item group owner is being deleted: ${DIR_A_ID}`]
          }
        }
      })
    })

    it('rejects leaf items as group owners', async () => {
      await seedItem({ id: NOTE_OWNER_ID, type: 'note', data: { source: 'owner', content: 'owner' } })

      let err: unknown
      try {
        service.createActive(KNOWLEDGE_BASE_ID, {
          groupId: NOTE_OWNER_ID,
          type: 'note',
          data: { source: 'child note', content: 'child note' }
        })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
        details: {
          fieldErrors: {
            groupId: [`Knowledge item group owner must be a directory or opt-in URL: ${NOTE_OWNER_ID}`]
          }
        }
      })
    })

    it('rejects blank group owner ids before hitting foreign key constraints', async () => {
      let err: unknown
      try {
        service.createActive(KNOWLEDGE_BASE_ID, {
          groupId: '   ',
          type: 'note',
          data: { source: 'child note', content: 'child note' }
        })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
        details: {
          fieldErrors: {
            groupId: ['Knowledge item group owner id is required when groupId is provided']
          }
        }
      })
    })

    it('translates missing base and missing group owner constraints', () => {
      let missingBaseErr: unknown
      try {
        service.createActive('missing-base', { type: 'note', data: { source: 'note', content: 'note' } })
      } catch (e) {
        missingBaseErr = e
      }
      expect(missingBaseErr).toMatchObject({
        code: ErrorCode.NOT_FOUND,
        status: 404
      })

      let missingOwnerErr: unknown
      try {
        service.createActive(KNOWLEDGE_BASE_ID, {
          groupId: 'missing-owner',
          type: 'note',
          data: { source: 'child note', content: 'child note' }
        })
      } catch (e) {
        missingOwnerErr = e
      }
      expect(missingOwnerErr).toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
        details: {
          fieldErrors: {
            groupId: [`Knowledge item group owner not found in base '${KNOWLEDGE_BASE_ID}': missing-owner`]
          }
        }
      })
    })

    it('rejects invalid persisted status error combinations', async () => {
      await expect(
        dbh.db.insert(knowledgeItemTable).values({
          baseId: KNOWLEDGE_BASE_ID,
          groupId: null,
          type: 'note',
          data: { source: 'invalid-note', content: 'invalid note' },
          status: 'completed',
          error: 'stale'
        })
      ).rejects.toThrow()

      await expect(
        dbh.db.insert(knowledgeItemTable).values({
          baseId: KNOWLEDGE_BASE_ID,
          groupId: null,
          type: 'note',
          data: { source: 'invalid-failed-note', content: 'invalid failed note' },
          status: 'failed',
          error: ''
        })
      ).rejects.toThrow()
    })

    it('rejects persisted progress statuses that do not match the item type', async () => {
      await expect(
        dbh.db.insert(knowledgeItemTable).values({
          baseId: KNOWLEDGE_BASE_ID,
          groupId: null,
          type: 'note',
          data: { source: 'invalid-note-phase', content: 'invalid note phase' },
          status: 'preparing',
          error: null
        })
      ).rejects.toThrow()

      await expect(
        dbh.db.insert(knowledgeItemTable).values({
          baseId: KNOWLEDGE_BASE_ID,
          groupId: null,
          type: 'directory',
          data: { source: '/docs' },
          status: 'reading',
          error: null
        })
      ).rejects.toThrow()
    })

    it('creates a file knowledge item with a copied relative path', async () => {
      const result = service.createActive(KNOWLEDGE_BASE_ID, {
        type: 'file',
        data: {
          source: '/docs/a.md',
          relativePath: 'a.md' as PosixRelativeFilePath
        }
      })

      expect(result).toMatchObject({
        type: 'file',
        data: {
          source: '/docs/a.md',
          relativePath: 'a.md' as PosixRelativeFilePath
        }
      })
    })
  })

  describe('getById', () => {
    it('returns a knowledge item by id', async () => {
      const seeded = await seedItem({ data: { source: 'stored note', content: 'stored note' } })

      const result = service.getById(seeded.id)

      expect(result).toMatchObject({
        id: seeded.id,
        data: { content: 'stored note' }
      })
    })

    it('throws NotFound when the knowledge item does not exist', () => {
      let err: unknown
      try {
        service.getById('missing')
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.NOT_FOUND,
        status: 404
      })
    })
  })

  describe('getSubtreeItems', () => {
    it('deduplicates overlapping subtrees and excludes both supplied roots among 32,767 IDs', async () => {
      await seedItem({ id: DIR_ROOT_ID, type: 'directory', data: { source: '/root' } })
      await seedItem({ id: DIR_CHILD_ID, groupId: DIR_ROOT_ID, type: 'directory', data: { source: '/root/child' } })
      await seedItem({ id: NOTE_GRANDCHILD_ID, groupId: DIR_CHILD_ID })
      const roots = [DIR_ROOT_ID, ...Array.from({ length: 32_765 }, (_, index) => `missing-${index}`), DIR_CHILD_ID]

      const all = service.getSubtreeItems(KNOWLEDGE_BASE_ID, roots, { includeRoots: true })
      expect(all.map((item) => item.id).sort()).toEqual([DIR_ROOT_ID, DIR_CHILD_ID, NOTE_GRANDCHILD_ID].sort())
      expect(service.getSubtreeItems(KNOWLEDGE_BASE_ID, roots).map((item) => item.id)).toEqual([NOTE_GRANDCHILD_ID])
    })

    it('returns only leaf knowledge items in the requested subtrees when leafOnly is true', async () => {
      await seedItem({ id: DIR_ROOT_ID, type: 'directory', data: { source: '/root' } })
      await seedItem({
        id: DIR_CHILD_ID,
        groupId: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/root/child' }
      })
      await seedItem({
        id: FILE_CHILD_ID,
        groupId: DIR_ROOT_ID,
        type: 'file',
        data: createFileItemData(FILE_CHILD_ID)
      })
      await seedItem({
        id: NOTE_GRANDCHILD_ID,
        groupId: DIR_CHILD_ID,
        type: 'note',
        data: { source: 'grandchild', content: 'grandchild' }
      })
      await seedItem({ id: NOTE_ROOT_ID, type: 'note', data: { source: 'root note', content: 'root note' } })

      const result = service.getSubtreeItems(KNOWLEDGE_BASE_ID, [DIR_ROOT_ID, NOTE_ROOT_ID, 'missing'], {
        includeRoots: true,
        leafOnly: true
      })
      const itemsById = new Map(result.map((item) => [item.id, item]))

      expect(result.map((item) => item.id).sort()).toEqual([FILE_CHILD_ID, NOTE_GRANDCHILD_ID, NOTE_ROOT_ID])
      expect(itemsById.get(FILE_CHILD_ID)).toMatchObject({
        id: FILE_CHILD_ID,
        baseId: KNOWLEDGE_BASE_ID,
        groupId: DIR_ROOT_ID,
        type: 'file',
        data: createFileItemData(FILE_CHILD_ID)
      })
      expect(itemsById.get(NOTE_GRANDCHILD_ID)).toMatchObject({
        id: NOTE_GRANDCHILD_ID,
        baseId: KNOWLEDGE_BASE_ID,
        groupId: DIR_CHILD_ID,
        type: 'note',
        data: { content: 'grandchild' }
      })
      expect(itemsById.has(DIR_ROOT_ID)).toBe(false)
      expect(itemsById.has(DIR_CHILD_ID)).toBe(false)
    })

    it('returns every descendant in the requested subtrees without roots by default', async () => {
      await seedItem({ id: DIR_ROOT_ID, type: 'directory', data: { source: '/root' } })
      await seedItem({
        id: DIR_CHILD_ID,
        groupId: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/root/child' }
      })
      await seedItem({
        id: FILE_CHILD_ID,
        groupId: DIR_CHILD_ID,
        type: 'file',
        data: createFileItemData(FILE_CHILD_ID)
      })
      await seedItem({
        id: NOTE_ROOT_ID,
        type: 'note',
        data: { source: 'root note', content: 'root note' }
      })

      const result = service.getSubtreeItems(KNOWLEDGE_BASE_ID, [DIR_ROOT_ID, DIR_CHILD_ID, NOTE_ROOT_ID, 'missing'])

      expect(result.map((item) => item.id).sort()).toEqual([FILE_CHILD_ID])
    })

    it('returns every descendant in the requested subtrees plus the roots themselves when includeRoots is true', async () => {
      await seedItem({ id: DIR_ROOT_ID, type: 'directory', data: { source: '/root' } })
      await seedItem({
        id: DIR_CHILD_ID,
        groupId: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/root/child' }
      })
      await seedItem({
        id: FILE_CHILD_ID,
        groupId: DIR_CHILD_ID,
        type: 'file',
        data: createFileItemData(FILE_CHILD_ID)
      })
      await seedItem({
        id: NOTE_ROOT_ID,
        type: 'note',
        data: { source: 'root note', content: 'root note' }
      })

      const result = service.getSubtreeItems(KNOWLEDGE_BASE_ID, [DIR_ROOT_ID, NOTE_ROOT_ID, 'missing'], {
        includeRoots: true
      })

      expect(result.map((item) => item.id).sort()).toEqual([DIR_CHILD_ID, DIR_ROOT_ID, FILE_CHILD_ID, NOTE_ROOT_ID])
    })

    it('deduplicates when an ancestor and its descendant are both passed as roots', async () => {
      await seedItem({ id: DIR_ROOT_ID, type: 'directory', data: { source: '/root' } })
      await seedItem({
        id: DIR_CHILD_ID,
        groupId: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/root/child' }
      })
      await seedItem({
        id: FILE_CHILD_ID,
        groupId: DIR_CHILD_ID,
        type: 'file',
        data: createFileItemData(FILE_CHILD_ID)
      })

      const result = service.getSubtreeItems(KNOWLEDGE_BASE_ID, [DIR_ROOT_ID, DIR_CHILD_ID], {
        includeRoots: true
      })

      expect(result.map((item) => item.id).sort()).toEqual([DIR_CHILD_ID, DIR_ROOT_ID, FILE_CHILD_ID])
    })

    it('reads the requested subtree including its root', async () => {
      await seedItem({ id: DIR_ROOT_ID, type: 'directory', data: { source: '/root' } })
      await seedItem({
        id: FILE_CHILD_ID,
        groupId: DIR_ROOT_ID,
        type: 'file',
        data: createFileItemData(FILE_CHILD_ID)
      })

      const result = service.getSubtreeItems(KNOWLEDGE_BASE_ID, [DIR_ROOT_ID], { includeRoots: true })

      expect(result.map((item) => item.id).sort()).toEqual([DIR_ROOT_ID, FILE_CHILD_ID])
    })

    it('returns an empty list when no roots are provided', () => {
      expect(service.getSubtreeItems(KNOWLEDGE_BASE_ID, [])).toEqual([])
    })
  })

  describe('setSubtreeStatus', () => {
    async function getItemRow(id: string) {
      const [row] = await dbh.db.select().from(knowledgeItemTable).where(eq(knowledgeItemTable.id, id)).limit(1)
      return row
    }

    it('exposes only deleting through the transaction-scoped API', () => {
      expectTypeOf<Parameters<KnowledgeItemService['setSubtreeStatusTx']>[3]>().toEqualTypeOf<'deleting'>()
    })

    it('does not overwrite deleting items when marking a subtree failed', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' },
        status: 'processing'
      })
      await seedItem({
        id: COMPLETED_CHILD_ID,
        groupId: DIR_ROOT_ID,
        data: { source: 'active', content: 'active' },
        status: 'processing'
      })
      await seedItem({
        id: DELETING_CHILD_ID,
        groupId: DIR_ROOT_ID,
        data: { source: 'deleting', content: 'deleting' },
        status: 'deleting'
      })

      expect(service.setSubtreeStatus(KNOWLEDGE_BASE_ID, [DIR_ROOT_ID], 'failed', { error: 'enqueue failed' })).toEqual(
        [DIR_ROOT_ID, COMPLETED_CHILD_ID]
      )
      await expect(getItemRow(DIR_ROOT_ID)).resolves.toMatchObject({ status: 'failed', error: 'enqueue failed' })
      await expect(getItemRow(COMPLETED_CHILD_ID)).resolves.toMatchObject({
        status: 'failed',
        error: 'enqueue failed'
      })
      await expect(getItemRow(DELETING_CHILD_ID)).resolves.toMatchObject({ status: 'deleting', error: null })
    })

    it('reconciles outer parent containers after failing a child subtree', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' },
        status: 'processing'
      })
      await seedItem({
        id: NOTE_1_ID,
        groupId: DIR_ROOT_ID,
        type: 'note',
        data: { source: 'note', content: 'note' },
        status: 'processing'
      })

      expect(service.setSubtreeStatus(KNOWLEDGE_BASE_ID, [NOTE_1_ID], 'failed', { error: 'enqueue failed' })).toEqual([
        NOTE_1_ID
      ])
      await expect(getItemRow(NOTE_1_ID)).resolves.toMatchObject({ status: 'failed', error: 'enqueue failed' })
      await expect(getItemRow(DIR_ROOT_ID)).resolves.toMatchObject({
        status: 'failed',
        error: 'One or more child items failed'
      })
    })

    it('marks a subtree deleting', async () => {
      await seedItem({ id: NOTE_1_ID, data: { source: 'note', content: 'note' }, status: 'processing' })

      expect(service.setSubtreeStatus(KNOWLEDGE_BASE_ID, [NOTE_1_ID], 'deleting')).toEqual([NOTE_1_ID])
      await expect(getItemRow(NOTE_1_ID)).resolves.toMatchObject({ status: 'deleting', error: null })
    })

    it('is a no-op to mark an already-deleting subtree deleting again', async () => {
      await seedItem({ id: NOTE_1_ID, data: { source: 'note', content: 'note' }, status: 'deleting' })

      expect(service.setSubtreeStatus(KNOWLEDGE_BASE_ID, [NOTE_1_ID], 'deleting')).toEqual([NOTE_1_ID])
      await expect(getItemRow(NOTE_1_ID)).resolves.toMatchObject({ status: 'deleting', error: null })
    })
  })

  describe('updateStatus', () => {
    async function getItemRow(id: string) {
      const [row] = await dbh.db.select().from(knowledgeItemTable).where(eq(knowledgeItemTable.id, id)).limit(1)
      return row
    }

    it('updates progress status and clears stale error fields', async () => {
      const seeded = await seedItem()

      const result = service.updateStatus(seeded.id, 'reading')

      expect(result).toMatchObject({
        id: seeded.id,
        status: 'reading',
        error: null
      })
      await expect(getItemRow(seeded.id)).resolves.toMatchObject({
        status: 'reading',
        error: null
      })
    })

    it('clears stale error when only status is supplied', async () => {
      const seeded = await seedItem({
        status: 'failed',
        error: 'previous failure'
      })

      const result = service.updateStatus(seeded.id, 'processing')

      expect(result).toMatchObject({
        id: seeded.id,
        status: 'processing',
        error: null
      })
      await expect(getItemRow(seeded.id)).resolves.toMatchObject({
        status: 'processing',
        error: null
      })
    })

    it('reconciles parent containers after a child reaches a terminal state', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' },
        status: 'processing'
      })
      await seedItem({
        id: NOTE_1_ID,
        groupId: DIR_ROOT_ID,
        type: 'note',
        data: { source: 'note', content: 'note' },
        status: 'reading'
      })

      service.updateStatus(NOTE_1_ID, 'completed')

      await expect(getItemRow(NOTE_1_ID)).resolves.toMatchObject({
        status: 'completed',
        error: null
      })
      await expect(getItemRow(DIR_ROOT_ID)).resolves.toMatchObject({
        status: 'completed',
        error: null
      })
    })

    it('preserves explicit failed container status instead of reconciling it from children', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' },
        status: 'preparing'
      })

      service.updateStatus(DIR_ROOT_ID, 'failed', { error: 'enqueue failed' })

      await expect(getItemRow(DIR_ROOT_ID)).resolves.toMatchObject({
        status: 'failed',
        error: 'enqueue failed'
      })
    })

    it('throws NotFound when updating status for a missing item', () => {
      let err: unknown
      try {
        service.updateStatus('missing', 'failed', { error: 'missing' })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.NOT_FOUND,
        status: 404
      })
    })

    it('normalizes failed status with a non-empty error', async () => {
      const seeded = await seedItem({
        status: 'reading',
        error: null
      })

      const result = service.updateStatus(seeded.id, 'failed', { error: '  read failed  ' })

      expect(result).toMatchObject({
        status: 'failed',
        error: 'read failed'
      })
      await expect(getItemRow(seeded.id)).resolves.toMatchObject({
        status: 'failed',
        error: 'read failed'
      })
    })

    it('rejects failed status without a non-empty error', async () => {
      const seeded = await seedItem()

      let err: unknown
      try {
        service.updateStatus(seeded.id, 'failed', { error: '   ' })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
        status: 422
      })
    })

    it('does not overwrite deleting items with a non-delete status', async () => {
      const seeded = await seedItem({
        status: 'deleting'
      })
      mockMainLoggerService.warn.mockClear()
      mockMainLoggerService.info.mockClear()

      const result = service.updateStatus(seeded.id, 'completed')

      expect(result).toMatchObject({
        id: seeded.id,
        status: 'deleting',
        error: null
      })
      await expect(getItemRow(seeded.id)).resolves.toMatchObject({
        status: 'deleting',
        error: null
      })
    })

    it('does not overwrite deleting items with failed status from settled jobs', async () => {
      const seeded = await seedItem({
        status: 'deleting'
      })
      mockMainLoggerService.warn.mockClear()
      mockMainLoggerService.info.mockClear()

      const result = service.updateStatus(seeded.id, 'failed', { error: 'cancelled' })

      expect(result).toMatchObject({
        id: seeded.id,
        status: 'deleting',
        error: null
      })
      await expect(getItemRow(seeded.id)).resolves.toMatchObject({
        status: 'deleting',
        error: null
      })
    })
  })

  describe('delete', () => {
    it('deletes the requested item by id', async () => {
      const seeded = await seedItem()

      expect(service.delete(seeded.id)).toBeUndefined()

      const rows = await dbh.db.select().from(knowledgeItemTable).where(eq(knowledgeItemTable.id, seeded.id))
      expect(rows).toHaveLength(0)
    })

    it('deletes file knowledge items by id', async () => {
      await seedItem({
        id: FILE_A_ID,
        type: 'file',
        data: createFileItemData(FILE_A_ID)
      })

      service.delete(FILE_A_ID)

      const rows = await dbh.db.select().from(knowledgeItemTable).where(eq(knowledgeItemTable.id, FILE_A_ID))
      expect(rows).toHaveLength(0)
    })

    it('deletes the owner item and all group members through DB cascade', async () => {
      await seedItem({
        id: DIR_OWNER_ID,
        type: 'directory',
        data: { source: '/docs' }
      })
      await seedItem({
        id: CHILD_A_ID,
        groupId: DIR_OWNER_ID,
        type: 'note',
        data: { source: 'a', content: 'a' }
      })
      await seedItem({
        id: CHILD_B_ID,
        groupId: DIR_OWNER_ID,
        type: 'file',
        data: createFileItemData(CHILD_B_ID)
      })
      await seedItem({
        id: OTHER_ITEM_ID,
        type: 'note',
        data: { source: 'keep me', content: 'keep me' }
      })

      service.delete(DIR_OWNER_ID)

      const remaining = await dbh.db.select().from(knowledgeItemTable).orderBy(knowledgeItemTable.id)
      expect(remaining.map((r) => r.id)).toEqual([OTHER_ITEM_ID])
    })

    it('deletes only matching items in the requested base among 32,766 IDs', async () => {
      const base = dbh.db.select().from(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, KNOWLEDGE_BASE_ID)).get()!
      await dbh.db.insert(knowledgeBaseTable).values({ ...base, id: 'kb-2', orderKey: 'a1', name: 'KB 2' })
      await seedItem({ id: OTHER_ITEM_ID, baseId: 'kb-2' })
      await seedItem({ id: NOTE_1_ID })
      await seedItem({ id: NOTE_ROOT_ID })
      const ids = [OTHER_ITEM_ID, ...Array.from({ length: 32_764 }, (_, index) => `missing-${index}`), NOTE_ROOT_ID]

      service.deleteItemsByIds(KNOWLEDGE_BASE_ID, ids)

      const remaining = await dbh.db.select({ id: knowledgeItemTable.id }).from(knowledgeItemTable)
      expect(remaining.map((row) => row.id).sort()).toEqual([NOTE_1_ID, OTHER_ITEM_ID].sort())
    })

    it('deletes descendants while keeping the requested root items', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' }
      })
      await seedItem({
        id: DIR_CHILD_ID,
        groupId: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs/child' }
      })
      await seedItem({
        id: FILE_GRANDCHILD_ID,
        groupId: DIR_CHILD_ID,
        type: 'file',
        data: createFileItemData(FILE_GRANDCHILD_ID)
      })
      await seedItem({
        id: OTHER_ITEM_ID,
        type: 'note',
        data: { source: 'keep me', content: 'keep me' }
      })

      const descendants = service.getSubtreeItems(KNOWLEDGE_BASE_ID, [DIR_ROOT_ID])
      service.deleteItemsByIds(
        KNOWLEDGE_BASE_ID,
        descendants.map((item) => item.id)
      )

      const remaining = await dbh.db.select().from(knowledgeItemTable).orderBy(knowledgeItemTable.id)
      expect(remaining.map((r) => r.id)).toEqual([DIR_ROOT_ID, OTHER_ITEM_ID])
    })

    it('deletes descendants when deleting a directory by id', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' }
      })
      await seedItem({
        id: DIR_CHILD_ID,
        groupId: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs/child' }
      })
      await seedItem({
        id: FILE_GRANDCHILD_ID,
        groupId: DIR_CHILD_ID,
        type: 'file',
        data: createFileItemData(FILE_GRANDCHILD_ID)
      })
      await seedItem({
        id: OTHER_ITEM_ID,
        type: 'note',
        data: { source: 'keep me', content: 'keep me' }
      })

      service.deleteItemsByIds(KNOWLEDGE_BASE_ID, [DIR_ROOT_ID])

      const remaining = await dbh.db.select().from(knowledgeItemTable).orderBy(knowledgeItemTable.id)
      expect(remaining.map((r) => r.id)).toEqual([OTHER_ITEM_ID])
    })

    it('throws NotFound when deleting a missing knowledge item', () => {
      let err: unknown
      try {
        service.delete('missing')
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.NOT_FOUND,
        status: 404
      })
    })
  })

  describe('updateIndexedRelativePath', () => {
    it('stores the processed markdown path on file item data', async () => {
      await seedItem({
        id: FILE_A_ID,
        type: 'file',
        data: createFileItemData(FILE_A_ID)
      })

      const result = service.updateIndexedRelativePath(FILE_A_ID, 'processed.md')

      expect(result).toMatchObject({
        id: FILE_A_ID,
        type: 'file',
        data: {
          source: `/docs/${FILE_A_ID.slice(0, 8)}.md`,
          relativePath: `${FILE_A_ID.slice(0, 8)}.md`,
          indexedRelativePath: 'processed.md' as PosixRelativeFilePath
        }
      })
    })

    it('rejects updating indexed path for a missing knowledge item', () => {
      let err: unknown
      try {
        service.updateIndexedRelativePath(OTHER_ITEM_ID, 'processed.md')
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.NOT_FOUND
      })
    })

    it('rejects updating indexed path for a non-file item', async () => {
      await seedItem({
        id: NOTE_A_ID,
        type: 'note',
        data: { source: 'note', content: 'note' }
      })

      let err: unknown
      try {
        service.updateIndexedRelativePath(NOTE_A_ID, 'processed.md')
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.VALIDATION_ERROR
      })
    })
  })

  describe('clearIndexedRelativePath', () => {
    it('removes the key instead of storing a sentinel, so the item indexes its own bytes again', async () => {
      await seedItem({
        id: FILE_A_ID,
        type: 'file',
        data: createFileItemData(FILE_A_ID)
      })
      service.updateIndexedRelativePath(FILE_A_ID, 'processed.md')

      const result = service.clearIndexedRelativePath(FILE_A_ID)

      // `toMaterialRelativePath` resolves the material with `indexedRelativePath ?? relativePath`,
      // so anything left under the key — including null — would keep pointing at the stale artifact.
      expect('indexedRelativePath' in result.data).toBe(false)
      expect(service.getById(FILE_A_ID).data).toEqual({
        source: `/docs/${FILE_A_ID.slice(0, 8)}.md`,
        relativePath: `${FILE_A_ID.slice(0, 8)}.md`
      })
    })
  })

  describe('updateSnapshotRelativePath', () => {
    it('stores the captured snapshot path on url item data, preserving source/url', async () => {
      await seedItem({
        id: ITEM_1_ID,
        type: 'url',
        data: { source: 'https://example.com', url: 'https://example.com' }
      })

      const result = service.updateSnapshotRelativePath(ITEM_1_ID, 'url', 'example.md')

      expect(result).toMatchObject({
        id: ITEM_1_ID,
        type: 'url',
        data: {
          source: 'https://example.com',
          url: 'https://example.com',
          relativePath: 'example.md' as PosixRelativeFilePath
        }
      })
    })

    it('stores the captured snapshot path on note item data, preserving source/content', async () => {
      await seedItem({
        id: NOTE_A_ID,
        type: 'note',
        data: { source: 'Meeting notes', content: '# Meeting\n\nbody' }
      })

      const result = service.updateSnapshotRelativePath(NOTE_A_ID, 'note', 'Meeting notes.md')

      expect(result).toMatchObject({
        id: NOTE_A_ID,
        type: 'note',
        data: {
          source: 'Meeting notes',
          content: '# Meeting\n\nbody',
          relativePath: 'Meeting notes.md' as PosixRelativeFilePath
        }
      })
    })

    it('rejects updating snapshot path for a missing knowledge item', () => {
      let err: unknown
      try {
        service.updateSnapshotRelativePath(OTHER_ITEM_ID, 'url', 'example.md')
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.NOT_FOUND
      })
    })

    it('rejects storing a url snapshot path on a note item', async () => {
      await seedItem({
        id: NOTE_A_ID,
        type: 'note',
        data: { source: 'note', content: 'note' }
      })

      let err: unknown
      try {
        service.updateSnapshotRelativePath(NOTE_A_ID, 'url', 'example.md')
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.VALIDATION_ERROR
      })
    })

    it('rejects storing a note snapshot path on a url item', async () => {
      await seedItem({
        id: ITEM_1_ID,
        type: 'url',
        data: { source: 'https://example.com', url: 'https://example.com' }
      })

      let err: unknown
      try {
        service.updateSnapshotRelativePath(ITEM_1_ID, 'note', 'note.md')
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.VALIDATION_ERROR
      })
    })
  })

  describe('updateDirectoryRelativePath', () => {
    it('stores the deduped raw/ prefix on directory item data, preserving source', async () => {
      await seedItem({
        id: DIR_A_ID,
        type: 'directory',
        data: { source: '/docs' }
      })

      const result = service.updateDirectoryRelativePath(DIR_A_ID, 'docs')

      expect(result).toMatchObject({
        id: DIR_A_ID,
        type: 'directory',
        data: {
          source: '/docs',
          relativePath: 'docs' as PosixRelativeFilePath
        }
      })
    })

    it('rejects updating directory relative path for a missing knowledge item', () => {
      let err: unknown
      try {
        service.updateDirectoryRelativePath(OTHER_ITEM_ID, 'docs')
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.NOT_FOUND
      })
    })

    it('rejects storing a directory relative path on a non-directory item', async () => {
      await seedItem({
        id: NOTE_A_ID,
        type: 'note',
        data: { source: 'note', content: 'note' }
      })

      let err: unknown
      try {
        service.updateDirectoryRelativePath(NOTE_A_ID, 'docs')
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.VALIDATION_ERROR
      })
    })
  })

  describe('container reconciliation', () => {
    async function getItemRow(id: string) {
      const [row] = await dbh.db.select().from(knowledgeItemTable).where(eq(knowledgeItemTable.id, id)).limit(1)
      return row
    }

    it('marks a parent container completed when its last child completes', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' },
        status: 'processing'
      })
      await seedItem({
        id: NOTE_1_ID,
        groupId: DIR_ROOT_ID,
        type: 'note',
        data: { source: 'note', content: 'note' },
        status: 'processing'
      })

      service.updateStatus(NOTE_1_ID, 'completed')

      await expect(getItemRow(DIR_ROOT_ID)).resolves.toMatchObject({
        id: DIR_ROOT_ID,
        status: 'completed',
        error: null
      })
    })

    it('marks nested containers completed after leaf descendants are deleted', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' },
        status: 'processing'
      })
      await seedItem({
        id: DIR_CHILD_ID,
        groupId: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs/child' },
        status: 'processing'
      })
      await seedItem({
        id: NOTE_1_ID,
        groupId: DIR_CHILD_ID,
        type: 'note',
        data: { source: 'note', content: 'note' },
        status: 'processing'
      })
      service.delete(NOTE_1_ID)

      await expect(getItemRow(DIR_CHILD_ID)).resolves.toMatchObject({ status: 'completed', error: null })
      await expect(getItemRow(DIR_ROOT_ID)).resolves.toMatchObject({ status: 'completed', error: null })
    })

    it('leaves a container processing while any immediate child is active', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' },
        status: 'processing'
      })
      await seedItem({
        id: NOTE_1_ID,
        groupId: DIR_ROOT_ID,
        type: 'note',
        data: { source: 'note', content: 'note' },
        status: 'processing'
      })

      service.updateStatus(NOTE_1_ID, 'processing')

      await expect(getItemRow(DIR_ROOT_ID)).resolves.toMatchObject({ status: 'processing', error: null })
    })

    it('marks a container failed when all immediate children are terminal and one failed', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' },
        status: 'processing'
      })
      await seedItem({
        id: NOTE_1_ID,
        groupId: DIR_ROOT_ID,
        type: 'note',
        data: { source: 'note', content: 'note' },
        status: 'failed',
        error: 'read failed'
      })

      service.updateStatus(NOTE_1_ID, 'failed', { error: 'read failed' })

      await expect(getItemRow(DIR_ROOT_ID)).resolves.toMatchObject({
        status: 'failed',
        error: 'One or more child items failed'
      })
    })

    it('keeps a preparing container unchanged while reconciling its parent', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' },
        status: 'processing'
      })
      await seedItem({
        id: DIR_CHILD_ID,
        groupId: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs/child' },
        status: 'preparing'
      })
      await seedItem({
        id: NOTE_1_ID,
        groupId: DIR_CHILD_ID,
        type: 'note',
        data: { source: 'note', content: 'note' },
        status: 'processing'
      })

      service.updateStatus(NOTE_1_ID, 'completed')

      await expect(getItemRow(DIR_CHILD_ID)).resolves.toMatchObject({ status: 'preparing', error: null })
      await expect(getItemRow(DIR_ROOT_ID)).resolves.toMatchObject({ status: 'processing', error: null })
    })

    it('leaves a deleting container untouched', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' },
        status: 'deleting'
      })
      await seedItem({
        id: NOTE_1_ID,
        groupId: DIR_ROOT_ID,
        type: 'note',
        data: { source: 'note', content: 'note' },
        status: 'processing'
      })

      service.updateStatus(NOTE_1_ID, 'completed')

      await expect(getItemRow(DIR_ROOT_ID)).resolves.toMatchObject({ status: 'deleting', error: null })
    })

    it('does not count deleting children as active', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' },
        status: 'processing'
      })
      await seedItem({
        id: COMPLETED_CHILD_ID,
        groupId: DIR_ROOT_ID,
        type: 'note',
        data: { source: 'completed', content: 'completed' },
        status: 'completed'
      })
      await seedItem({
        id: DELETING_CHILD_ID,
        groupId: DIR_ROOT_ID,
        type: 'note',
        data: { source: 'deleting', content: 'deleting' },
        status: 'deleting'
      })

      service.updateStatus(COMPLETED_CHILD_ID, 'completed')

      await expect(getItemRow(DIR_ROOT_ID)).resolves.toMatchObject({ status: 'completed', error: null })
    })

    it('reconciles surviving parent containers after hard deleting their last active child', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' },
        status: 'processing'
      })
      await seedItem({
        id: NOTE_1_ID,
        groupId: DIR_ROOT_ID,
        type: 'note',
        data: { source: 'note', content: 'note' },
        status: 'processing'
      })

      service.deleteItemsByIds(KNOWLEDGE_BASE_ID, [NOTE_1_ID])

      await expect(getItemRow(NOTE_1_ID)).resolves.toBeUndefined()
      await expect(getItemRow(DIR_ROOT_ID)).resolves.toMatchObject({ status: 'completed', error: null })
    })

    it('reconciles containers bottom-up after active leaves are deleted', async () => {
      await seedItem({
        id: DIR_A_ID,
        type: 'directory',
        data: { source: '/docs/a' },
        status: 'processing'
      })
      await seedItem({
        id: FILE_A_ID,
        groupId: DIR_A_ID,
        type: 'file',
        data: createFileItemData(FILE_A_ID),
        status: 'processing'
      })
      await seedItem({
        id: DIR_B_ID,
        groupId: DIR_A_ID,
        type: 'directory',
        data: { source: '/docs/a/b' },
        status: 'processing'
      })
      await seedItem({
        id: FILE_B_ID,
        groupId: DIR_B_ID,
        type: 'file',
        data: createFileItemData(FILE_B_ID),
        status: 'processing'
      })

      service.delete(FILE_B_ID)

      await expect(getItemRow(DIR_B_ID)).resolves.toMatchObject({ status: 'completed', error: null })
      await expect(getItemRow(DIR_A_ID)).resolves.toMatchObject({ status: 'processing', error: null })

      service.delete(FILE_A_ID)

      await expect(getItemRow(DIR_A_ID)).resolves.toMatchObject({ status: 'completed', error: null })
    })

    it('pulls a completed container back to processing when createActive adds a new child', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' },
        status: 'completed'
      })

      service.createActive(KNOWLEDGE_BASE_ID, {
        groupId: DIR_ROOT_ID,
        type: 'note',
        data: { source: 'note', content: 'note' }
      })

      await expect(getItemRow(DIR_ROOT_ID)).resolves.toMatchObject({ status: 'processing', error: null })
    })

    it('rolls back the createActive INSERT when the ancestor rollup throws (one transaction)', async () => {
      await seedItem({
        id: DIR_ROOT_ID,
        type: 'directory',
        data: { source: '/docs' },
        status: 'completed'
      })
      const before = service.getItemsByBaseId(KNOWLEDGE_BASE_ID).length

      // The INSERT and the ancestor rollup share one transaction: a reconcile
      // failure must unwind the freshly-inserted child, or the caller (which never
      // sees the committed row) deletes its copied source file and strands the row.
      vi.spyOn(
        service as unknown as { reconcileContainersTx: () => void },
        'reconcileContainersTx'
      ).mockImplementationOnce(() => {
        throw new Error('reconcile boom')
      })

      expect(() =>
        service.createActive(KNOWLEDGE_BASE_ID, {
          groupId: DIR_ROOT_ID,
          type: 'note',
          data: { source: 'note', content: 'note' }
        })
      ).toThrow('reconcile boom')

      // No orphan child was committed and the parent stays completed — its rollup
      // rolled back together with the INSERT.
      expect(service.getItemsByBaseId(KNOWLEDGE_BASE_ID)).toHaveLength(before)
      await expect(getItemRow(DIR_ROOT_ID)).resolves.toMatchObject({ status: 'completed', error: null })
    })
  })

  describe('malformed JSON data resilience', () => {
    function corruptItemData(id: string, rawData: string) {
      dbh.sqlite.prepare('UPDATE knowledge_item SET data = ? WHERE id = ?').run(rawData, id)
    }

    it('list skips rows with malformed JSON data and returns healthy items with accurate total', async () => {
      await seedItem({ id: ITEM_1_ID, data: { source: 'healthy', content: 'ok' } })
      await seedItem({ id: ITEM_2_ID, data: { source: 'broken', content: 'bad' } })
      corruptItemData(ITEM_2_ID, '{truncated')

      const result = service.list(KNOWLEDGE_BASE_ID, { limit: 1 })

      expect(result.items.map((item) => item.id)).toEqual([ITEM_1_ID])
      expect(result.total).toBe(1)
      expect(result.nextCursor).toBeUndefined()
    })

    it('list sorted by name tolerates malformed JSON in knowledge_item_name', async () => {
      await seedItem({ id: ITEM_1_ID, data: { source: 'beta', content: 'b' } })
      await seedItem({ id: NOTE_1_ID, data: { source: 'alpha', content: 'a' } })
      await seedItem({ id: ITEM_2_ID, data: { source: 'broken', content: 'x' } })
      corruptItemData(ITEM_2_ID, '')

      const result = service.list(KNOWLEDGE_BASE_ID, { limit: 1, sortBy: 'name', sortOrder: 'asc' })

      expect(result.items.map((item) => item.id)).toEqual([NOTE_1_ID])
      expect(result.total).toBe(2)
      expect(result.nextCursor).toBeDefined()
    })

    it.each(['', '{truncated', 'null'])(
      'complete-membership reads throw instead of omitting an unreadable row (data = %j)',
      async (rawData) => {
        await seedItem({ id: DIR_ROOT_ID, type: 'directory', data: { source: '/docs' }, status: 'completed' })
        await seedItem({ id: CHILD_A_ID, groupId: DIR_ROOT_ID, data: { source: 'ok', content: 'ok' } })
        await seedItem({ id: CHILD_B_ID, groupId: DIR_ROOT_ID, data: { source: 'bad', content: 'bad' } })
        await seedItem({ id: ITEM_1_ID, data: { source: 'root', content: 'root' } })
        corruptItemData(CHILD_B_ID, rawData)
        corruptItemData(ITEM_1_ID, rawData)

        expect(() => service.getSubtreeItems(KNOWLEDGE_BASE_ID, [DIR_ROOT_ID], { includeRoots: true })).toThrow()
        expect(() => service.getItemsByBaseId(KNOWLEDGE_BASE_ID)).toThrow()
        expect(() => service.getRootItemsByBaseId(KNOWLEDGE_BASE_ID)).toThrow()
      }
    )

    it('delete physically removes a row with malformed JSON data', async () => {
      await seedItem({ id: ITEM_1_ID, data: { source: 'broken', content: 'bad' } })
      corruptItemData(ITEM_1_ID, '')

      expect(() => service.delete(ITEM_1_ID)).not.toThrow()
      const row = dbh.sqlite.prepare('SELECT count(*) AS count FROM knowledge_item WHERE id = ?').get(ITEM_1_ID) as {
        count: number
      }
      expect(row.count).toBe(0)
    })
  })
})
