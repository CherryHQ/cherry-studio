import { setupTestDatabase } from '@test-helpers/db'
import { APICallError } from 'ai'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import { messageService } from '@data/services/MessageService'
import '@data/services/TopicService'
import { createDashScopeProvider } from '@main/ai/provider/custom/dashscope/dashscopeProvider'
import { serializeError } from '@main/ai/utils/serializeError'

import { MessageServiceBackend } from '../../persistence/backends/MessageServiceBackend'
import { PersistenceListener } from '../PersistenceListener'

describe('PersistenceListener + SQLite', () => {
  const database = setupTestDatabase()

  it('persists the safe diagnostic from a DashScope HTTP rejection', async () => {
    const topicId = 'dashscope-rejection'
    const apiKey = 'sk-proj-fixtureDashScopeCredential'
    const prompt = 'fixture-private-prompt'
    const responseBody =
      '{"error":{"code":"invalid_parameter_error","param":null,"message":"Download multimodal file timed out","type":"invalid_request_error"}}'
    database.db.insert(topicTable).values({ id: topicId, activeNodeId: null, orderKey: 'a0' }).run()
    messageService.createRootMessageTx(database.db, topicId)
    const { placeholders } = messageService.createUserMessageWithPlaceholders({
      topicId,
      userMessage: { mode: 'create', dto: { role: 'user', data: { parts: [{ type: 'text', text: prompt }] } } },
      placeholders: [{ role: 'assistant', data: { parts: [] } }]
    })
    const { id } = placeholders[0]
    expect(messageService.getById(id).status).toBe('pending')

    const model = createDashScopeProvider({
      baseURL: 'https://dashscope.example.invalid/compatible-mode/v1',
      apiKey,
      fetch: async (_input, init) => {
        expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${apiKey}`)
        expect(init?.body).toContain(prompt)
        return new Response(responseBody, { status: 400, headers: { 'content-type': 'application/json' } })
      }
    }).languageModel('qwen-vl-max')
    const error = await model
      .doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: prompt }] }] })
      .then(undefined, (error: unknown) => error)
    expect(APICallError.isInstance(error)).toBe(true)

    const listener = new PersistenceListener({
      topicId,
      backend: new MessageServiceBackend({ assistantMessageId: id }),
      onPersistFailed: () => {}
    })
    await listener.onError({ status: 'error', anchorMessageId: id, error: serializeError(error) })

    const row = database.db.select().from(messageTable).where(eq(messageTable.id, id)).get()
    expect(row?.status).toBe('error')
    const part = row?.data.parts?.find((part) => part.type === 'data-error')
    expect(part?.data).toMatchObject({
      statusCode: 400,
      code: 'invalid_parameter_error',
      message: 'Download multimodal file timed out',
      responseBody: null,
      data: null
    })
    expect(JSON.stringify(row)).not.toContain(apiKey)
    expect(JSON.stringify(row)).not.toContain(prompt)
    expect(Buffer.byteLength(part?.data.message ?? '', 'utf8')).toBeLessThanOrEqual(2_000)
    expect(Buffer.byteLength(part?.data.code ?? '', 'utf8')).toBeLessThanOrEqual(80)
  })
})
