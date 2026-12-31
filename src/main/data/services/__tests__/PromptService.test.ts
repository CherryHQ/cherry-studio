import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { promptTable } from '@data/db/schemas/prompt'
import { promptService } from '@data/services/PromptService'
import { DataApiError, ErrorCode } from '@shared/data/api/errors'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))

vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

const PROMPT_ID_MISSING = '11111111-1111-4111-8111-111111111111'

async function seedPrompt(title = 'Hello', content = 'Prompt body') {
  return promptService.create({ title, content })
}

describe('PromptService', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    notifyDataApiDataChangeMock.mockReset()
  })

  describe('create', () => {
    it('should create a prompt with title, content, timestamps, and an order key', async () => {
      const result = promptService.create({ title: 'T1', content: 'C1' })

      expect(result).toMatchObject({ title: 'T1', content: 'C1' })
      expect(result).not.toHaveProperty('visibility')
      expect(result.orderKey.length).toBeGreaterThan(0)
      expect(result.createdAt).toEqual(expect.any(String))
      expect(result.updatedAt).toEqual(expect.any(String))

      const [row] = await dbh.db.select().from(promptTable).where(eq(promptTable.id, result.id))
      expect(row.orderKey.length).toBeGreaterThan(0)
      expect(row.title).toBe('T1')
      expect(row.content).toBe('C1')
    })
  })

  describe('list', () => {
    it('should return prompts ordered by orderKey', async () => {
      const a = await seedPrompt('A', 'a')
      const b = await seedPrompt('B', 'b')

      const all = promptService.list()
      expect(all.map((p) => p.id)).toEqual([a.id, b.id])
    })

    it('should return an empty array when no prompts exist', async () => {
      expect(promptService.list()).toEqual([])
    })

    it('should filter by search on title', async () => {
      await seedPrompt('Daily Report', 'body')
      await seedPrompt('Meeting Notes', 'body')

      const all = promptService.list({ search: 'daily' })
      expect(all.map((p) => p.title)).toEqual(['Daily Report'])
    })

    it('should filter by search on content', async () => {
      await seedPrompt('A', 'Summarize unread email')
      await seedPrompt('B', 'Draft changelog')

      const all = promptService.list({ search: 'email' })
      expect(all.map((p) => p.title)).toEqual(['A'])
    })

    it('should treat %/_ in search as literals, not wildcards', async () => {
      await seedPrompt('percent_100', 'exact')
      await seedPrompt('noMatch', 'exact')

      const underscore = promptService.list({ search: 'percent_' })
      expect(underscore.map((p) => p.title)).toEqual(['percent_100'])

      const literalMiss = promptService.list({ search: '_Match' })
      expect(literalMiss).toHaveLength(0)
    })
  })

  describe('getById', () => {
    it('should return the prompt when found', async () => {
      const p = await seedPrompt()
      expect(promptService.getById(p.id)).toMatchObject({ id: p.id, title: p.title, content: p.content })
    })

    it('should throw NOT_FOUND when the prompt does not exist', async () => {
      expect(() => promptService.getById(PROMPT_ID_MISSING)).toThrow(DataApiError)
      let err: unknown
      try {
        promptService.getById(PROMPT_ID_MISSING)
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })

  describe('update', () => {
    it('should update title and content in place', async () => {
      const p = await seedPrompt('title', 'original')

      const updated = promptService.update(p.id, { title: 'renamed', content: 'edited' })

      expect(updated).toMatchObject({ id: p.id, title: 'renamed', content: 'edited' })
      const [row] = await dbh.db.select().from(promptTable).where(eq(promptTable.id, p.id))
      expect(row).toMatchObject({ title: 'renamed', content: 'edited' })
    })

    it('should support partial updates', async () => {
      const p = await seedPrompt('title', 'body')

      expect(promptService.update(p.id, { title: 'renamed' })).toMatchObject({
        title: 'renamed',
        content: 'body'
      })
      expect(promptService.update(p.id, { content: 'updated' })).toMatchObject({
        title: 'renamed',
        content: 'updated'
      })
    })

    it('should throw NOT_FOUND when the prompt does not exist', async () => {
      let err: unknown
      try {
        promptService.update(PROMPT_ID_MISSING, { title: 'x' })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })

  describe('delete', () => {
    it('should delete the prompt row', async () => {
      const p = await seedPrompt('t', 'v1')

      promptService.delete(p.id)

      const prompts = await dbh.db.select().from(promptTable).where(eq(promptTable.id, p.id))
      expect(prompts).toHaveLength(0)
    })

    it('should throw NOT_FOUND when the prompt does not exist', async () => {
      let err: unknown
      try {
        promptService.delete(PROMPT_ID_MISSING)
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })

  describe('reorder', () => {
    it("should move a prompt to the first position via { position: 'first' }", async () => {
      const a = await seedPrompt('a', 'a')
      const b = await seedPrompt('b', 'b')
      const c = await seedPrompt('c', 'c')

      promptService.reorder(c.id, { position: 'first' })

      const ids = promptService.list().map((p) => p.id)
      expect(ids).toEqual([c.id, a.id, b.id])
    })

    it('should move a prompt to before an anchor', async () => {
      const a = await seedPrompt('a', 'a')
      const b = await seedPrompt('b', 'b')
      const c = await seedPrompt('c', 'c')

      promptService.reorder(c.id, { before: b.id })

      const ids = promptService.list().map((p) => p.id)
      expect(ids).toEqual([a.id, c.id, b.id])
    })

    it('should throw NOT_FOUND when the target does not exist', async () => {
      let err: unknown
      try {
        promptService.reorder(PROMPT_ID_MISSING, { position: 'first' })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })

    it('should throw NOT_FOUND when the before anchor does not exist', async () => {
      const a = await seedPrompt('a', 'a')
      let err: unknown
      try {
        promptService.reorder(a.id, { before: PROMPT_ID_MISSING })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })

    it('should touch only the target row', async () => {
      const a = await seedPrompt('a', 'a')
      const b = await seedPrompt('b', 'b')
      const c = await seedPrompt('c', 'c')

      const [aBefore] = await dbh.db.select().from(promptTable).where(eq(promptTable.id, a.id))
      const [bBefore] = await dbh.db.select().from(promptTable).where(eq(promptTable.id, b.id))

      promptService.reorder(c.id, { position: 'first' })

      const [aAfter] = await dbh.db.select().from(promptTable).where(eq(promptTable.id, a.id))
      const [bAfter] = await dbh.db.select().from(promptTable).where(eq(promptTable.id, b.id))
      const [cAfter] = await dbh.db.select().from(promptTable).where(eq(promptTable.id, c.id))

      expect(aAfter.orderKey).toBe(aBefore.orderKey)
      expect(bAfter.orderKey).toBe(bBefore.orderKey)
      expect(cAfter.orderKey < aBefore.orderKey).toBe(true)
    })
  })

  describe('reorderBatch', () => {
    it('should apply multiple moves atomically per id', async () => {
      const a = await seedPrompt('a', 'a')
      const b = await seedPrompt('b', 'b')
      const c = await seedPrompt('c', 'c')

      promptService.reorderBatch([
        { id: c.id, anchor: { position: 'first' } },
        { id: a.id, anchor: { position: 'last' } }
      ])

      const ids = promptService.list().map((p) => p.id)
      expect(ids).toEqual([c.id, b.id, a.id])
    })

    it('should throw NOT_FOUND when a move references a missing anchor', async () => {
      const a = await seedPrompt('a', 'a')
      const b = await seedPrompt('b', 'b')

      let err: unknown
      try {
        promptService.reorderBatch([
          { id: a.id, anchor: { position: 'first' } },
          { id: b.id, anchor: { before: PROMPT_ID_MISSING } }
        ])
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })

  describe('data change notifications', () => {
    it('publishes the prompt collection and entity read models after create', async () => {
      const prompt = await seedPrompt()

      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/prompts', kind: 'membership', entityIds: [prompt.id] },
        { endpoint: '/prompts/:id', entityIds: [prompt.id] }
      ])
    })
  })
})
