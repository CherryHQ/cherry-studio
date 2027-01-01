import { resolve } from 'node:path'

import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { tool, type ModelMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import '@data/services/ProviderRegistryService'
import { AiService } from '@main/ai/AiService'
import type { CompactionAnchorData } from '@shared/ai/compaction'
import { createUniqueModelId, ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

const PROVIDER_ID = 'aimock'
const CHAT_MODEL_ID = 'in-loop-chat'
const COMPRESSOR_MODEL_ID = 'in-loop-compressor'
const TOOL_NAME = 'read_section'
const CONTEXT_WINDOW = 8_000

const systemPrompt = `SYSTEM_HEADER ${'word '.repeat(6_500)}`
const summaryOne = `SUMMARY_ONE ${'word '.repeat(500)}`
const summaryTwo = `SUMMARY_TWO ${'word '.repeat(60)}`

const initialMessages: ModelMessage[] = [
  { role: 'user', content: `OLD_USER ${'word '.repeat(900)}` },
  { role: 'assistant', content: `OLD_ASSISTANT ${'word '.repeat(100)}` },
  { role: 'user', content: 'CURRENT_USER inspect the report' }
]

function wireText(body: Record<string, unknown>): string {
  return JSON.stringify(body.messages ?? [])
}

describe('in-loop compaction through AiService (@copilotkit/aimock)', () => {
  const dbh = setupTestDatabase()
  const ai = setupAiPipeline({ wireTap: true })

  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue(
      'chat.context_settings.compress.model_id',
      `${PROVIDER_ID}::${COMPRESSOR_MODEL_ID}`
    )
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.threshold_percent', 80)
    MockApplicationUtils.setService('AiStreamManager', { hasPendingSteer: () => false })

    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.provider_registry.data'
        ? resolve('packages/provider-registry/data', file ?? '')
        : getPath(key, file)
    )

    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: PROVIDER_ID,
        presetProviderId: null,
        name: 'AIMock',
        isEnabled: true,
        orderKey: 'a0',
        apiKeys: [{ id: 'k1', key: 'aimock-key', isEnabled: true }],
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: ai.baseUrl,
            adapterFamily: 'openai'
          }
        },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
      .run()

    dbh.db
      .insert(userModelTable)
      .values([
        {
          id: `${PROVIDER_ID}::${CHAT_MODEL_ID}`,
          providerId: PROVIDER_ID,
          modelId: CHAT_MODEL_ID,
          name: CHAT_MODEL_ID,
          capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
          supportsStreaming: true,
          isEnabled: true,
          orderKey: 'a0',
          endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
          contextWindow: CONTEXT_WINDOW
        },
        {
          id: `${PROVIDER_ID}::${COMPRESSOR_MODEL_ID}`,
          providerId: PROVIDER_ID,
          modelId: COMPRESSOR_MODEL_ID,
          name: COMPRESSOR_MODEL_ID,
          capabilities: [],
          supportsStreaming: true,
          isEnabled: true,
          orderKey: 'a1',
          endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
          contextWindow: CONTEXT_WINDOW
        }
      ])
      .run()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
  })

  it('uses provider overhead, folds again on overflow, and sends the folded prompts through the real compactor', async () => {
    ai.on(
      { model: CHAT_MODEL_ID, hasToolResult: false },
      {
        toolCalls: [{ name: TOOL_NAME, arguments: JSON.stringify({ section: 'first' }) }],
        usage: { input_tokens: 7_600, output_tokens: 20, total_tokens: 7_620 }
      }
    )
    ai.on(
      { model: CHAT_MODEL_ID, toolResultContains: 'FIRST_RESULT' },
      {
        toolCalls: [{ name: TOOL_NAME, arguments: JSON.stringify({ section: 'second' }) }],
        usage: { input_tokens: 7_600, output_tokens: 20, total_tokens: 7_620 }
      }
    )
    ai.on(
      { model: CHAT_MODEL_ID, toolResultContains: 'SECOND_RESULT' },
      {
        content: 'FINAL_ANSWER',
        usage: { input_tokens: 7_600, output_tokens: 5, total_tokens: 7_605 }
      }
    )
    ai.on(
      {
        model: COMPRESSOR_MODEL_ID,
        predicate: (request) => JSON.stringify(request.messages).includes('OLD_USER')
      },
      { content: summaryOne }
    )
    ai.on(
      {
        model: COMPRESSOR_MODEL_ID,
        predicate: (request) => JSON.stringify(request.messages).includes('SUMMARY_ONE')
      },
      { content: summaryTwo }
    )

    const invocations: string[] = []
    const compactionEvents: CompactionAnchorData[] = []
    const service = new AiService()

    const result = await service.generateText({
      uniqueModelId: createUniqueModelId(PROVIDER_ID, CHAT_MODEL_ID),
      conversation: { id: 'conv-in-loop-compaction', topicId: 'topic-in-loop-compaction' },
      system: systemPrompt,
      messages: initialMessages,
      requestOptions: { maxRetries: 0, signal: new AbortController().signal },
      callOverrides: {
        tools: {
          [TOOL_NAME]: tool({
            description: 'Read one report section',
            inputSchema: z.object({ section: z.string() }),
            execute: async ({ section }) => {
              invocations.push(section)
              if (section === 'first') return `FIRST_RESULT ${'word '.repeat(300)}`
              if (section === 'second') return `SECOND_RESULT ${'word '.repeat(1_100)}`
              throw new Error(`Unexpected section: ${section}`)
            }
          })
        }
      },
      compactionSink: (_anchorId, data) => compactionEvents.push(data)
    })

    expect(result.text).toBe('FINAL_ANSWER')
    expect(invocations).toEqual(['first', 'second'])
    expect(compactionEvents.map((event) => [event.phase, event.status])).toEqual([
      ['in-loop', 'compacting'],
      ['in-loop', 'done'],
      ['in-loop', 'compacting'],
      ['in-loop', 'done']
    ])
    for (const event of compactionEvents.filter((candidate) => candidate.status === 'done')) {
      expect(event.preTokens).toBeGreaterThan(event.postTokens!)
    }

    expect(ai.wireRequests.map((request) => request.path)).toEqual([
      '/v1/chat/completions',
      '/v1/chat/completions',
      '/v1/chat/completions',
      '/v1/chat/completions',
      '/v1/chat/completions'
    ])
    expect(ai.wireRequests.map((request) => request.status)).toEqual([200, 200, 200, 200, 200])
    expect(ai.wireRequests.map((request) => request.body.model)).toEqual([
      CHAT_MODEL_ID,
      COMPRESSOR_MODEL_ID,
      CHAT_MODEL_ID,
      COMPRESSOR_MODEL_ID,
      CHAT_MODEL_ID
    ])

    const [firstMain, firstCompressor, secondMain, secondCompressor, finalMain] = ai.wireRequests
    expect(wireText(firstMain.body)).toContain('OLD_USER')
    expect(wireText(firstMain.body)).toContain('SYSTEM_HEADER')
    expect(JSON.stringify(firstMain.body.tools ?? [])).toContain(TOOL_NAME)

    expect(wireText(firstCompressor.body)).toContain('OLD_USER')
    expect(wireText(firstCompressor.body)).toContain('Write a continuation summary')
    expect(wireText(firstCompressor.body)).not.toContain('FIRST_RESULT')

    expect(wireText(secondMain.body)).toContain('SUMMARY_ONE')
    expect(wireText(secondMain.body)).toContain('FIRST_RESULT')
    expect(wireText(secondMain.body)).not.toContain('OLD_USER')
    expect(wireText(secondMain.body)).not.toContain('OLD_ASSISTANT')

    expect(wireText(secondCompressor.body)).toContain('SUMMARY_ONE')
    expect(wireText(secondCompressor.body)).toContain(TOOL_NAME)
    expect(wireText(secondCompressor.body)).not.toContain('OLD_USER')
    expect(wireText(secondCompressor.body)).not.toContain('OLD_ASSISTANT')
    expect(wireText(secondCompressor.body)).toContain('Write a continuation summary')

    expect(wireText(finalMain.body)).toContain('SUMMARY_TWO')
    expect(wireText(finalMain.body)).toContain('SECOND_RESULT')
    expect(wireText(finalMain.body)).not.toContain('SUMMARY_ONE')
    expect(wireText(finalMain.body)).not.toContain('OLD_USER')
  })
})
