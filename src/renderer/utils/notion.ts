import type { Client } from '@notionhq/client'

export const NOTION_API_VERSION = '2025-09-03'

export async function getNotionDataSourceId(client: Client, databaseId: string): Promise<string | undefined> {
  const database = await client.request<{ data_sources?: Array<{ id: string }> }>({
    method: 'get',
    path: `databases/${encodeURIComponent(databaseId.trim())}`
  })
  return database.data_sources?.length === 1 ? database.data_sources[0]?.id : undefined
}

export function createNotionExportPage(client: Client, dataSourceId: string, titleProperty: string, title: string) {
  return client.request<{ id: string }>({
    method: 'post',
    path: 'pages',
    body: {
      parent: { type: 'data_source_id', data_source_id: dataSourceId },
      properties: { [titleProperty]: { title: [{ text: { content: title } }] } }
    }
  })
}
