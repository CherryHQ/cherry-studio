import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, describe, expect, it } from 'vitest'

import { knowledgeBaseTable, knowledgeItemTable } from '@data/db/schemas/knowledge'
import { t } from '@main/i18n'
import type { PosixRelativeFilePath } from '@shared/utils/file'

import { knowledgeHandlers } from '../knowledges'

describe('Knowledge item reads', () => {
  const dbh = setupTestDatabase()

  afterEach(() => MockMainPreferenceServiceUtils.resetMocks())

  it('localizes an existing Markdown conflict when reopening the same knowledge base in another language', async () => {
    const baseId = '11111111-1111-4111-8111-111111111111'
    const path = '/knowledge/raw/Conflict & 日本語.md'
    const storedError = `Knowledge file already exists: ${path}`
    dbh.db
      .insert(knowledgeBaseTable)
      .values({
        id: baseId,
        name: 'Documents',
        orderKey: 'a0',
        status: 'completed',
        chunkSize: 1024,
        chunkOverlap: 200
      })
      .run()
    const conflict = dbh.db
      .insert(knowledgeItemTable)
      .values({
        baseId,
        type: 'file',
        data: {
          source: '/incoming/Conflict & 日本語.pdf',
          relativePath: 'Conflict & 日本語.pdf' as PosixRelativeFilePath
        },
        status: 'failed',
        error: storedError
      })
      .returning()
      .get()

    const listItems = () => knowledgeHandlers['/knowledge-bases/:id/items'].GET({ params: { id: baseId } })

    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'en-US')
    expect(await listItems()).toMatchObject({ items: [{ id: conflict.id, error: storedError }] })

    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'zh-CN')
    const translated = t('knowledge.file.already_exists', { path }, 'zh-CN')
    expect(await listItems()).toMatchObject({ items: [{ id: conflict.id, status: 'failed', error: translated }] })
    const detail = await knowledgeHandlers['/knowledge-items/:id'].GET({ params: { id: conflict.id } })
    expect(detail).toMatchObject({ error: translated })
    expect(dbh.db.select().from(knowledgeItemTable).get()?.error).toBe(storedError)
  })
})
