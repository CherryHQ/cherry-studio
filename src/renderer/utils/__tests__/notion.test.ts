import { Client } from '@notionhq/client'
import { describe, expect, it } from 'vitest'

import { createNotionExportPage, getNotionDataSourceId, NOTION_API_VERSION } from '../notion'

describe('Notion export requests', () => {
  it('looks up the saved database and creates pages in its data source using the same API version', async () => {
    const requests: Array<{ url: string; method?: string; headers?: Record<string, string>; body?: string }> = []
    const client = new Client({
      auth: 'test-token',
      notionVersion: NOTION_API_VERSION,
      fetch: async (url, options) => {
        requests.push({ url, ...options })
        return Response.json(
          options?.method === 'GET' ? { data_sources: [{ id: 'source-id', name: 'Notes' }] } : { id: 'page-id' }
        )
      }
    })

    const sourceId = await getNotionDataSourceId(client, ' database-id ')
    expect(sourceId).toBe('source-id')
    await expect(createNotionExportPage(client, 'source-id', 'Name', 'Saved note')).resolves.toEqual({ id: 'page-id' })

    expect(requests).toMatchObject([
      {
        url: 'https://api.notion.com/v1/databases/database-id',
        method: 'GET',
        headers: { 'Notion-Version': '2025-09-03' }
      },
      {
        url: 'https://api.notion.com/v1/pages',
        method: 'POST',
        headers: { 'Notion-Version': '2025-09-03' }
      }
    ])
    expect(JSON.parse(requests[1].body ?? '')).toEqual({
      parent: { type: 'data_source_id', data_source_id: 'source-id' },
      properties: { Name: { title: [{ text: { content: 'Saved note' } }] } }
    })
  })

  it.each([{ data_sources: [] }, { data_sources: [{ id: 'first' }, { id: 'second' }] }])(
    'leaves the destination unresolved for %j',
    async (database) => {
      const client = new Client({
        auth: 'test-token',
        notionVersion: NOTION_API_VERSION,
        fetch: async () => Response.json(database)
      })

      await expect(getNotionDataSourceId(client, 'database-id')).resolves.toBeUndefined()
    }
  )
})
