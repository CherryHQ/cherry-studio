import { resolve } from 'node:path'

import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { tool } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import '@data/services/ProviderRegistryService'
import { redactionAuditService } from '@data/services/RedactionAuditService'
import { AiService } from '@main/ai/AiService'
import { BaseService } from '@main/core/lifecycle'
import { ENDPOINT_TYPE, type EndpointType, MODEL_CAPABILITY } from '@shared/data/types/model'
import { DEFAULT_REDACTION_SETTINGS } from '@shared/data/types/redaction'

import { redactionService } from '../RedactionService'

describe('privacy redaction through Cherry model requests', () => {
  const dbh = setupTestDatabase()
  const ai = setupAiPipeline({ wireTap: true })

  beforeEach(() => {
    BaseService.resetInstances()
    redactionService.sessions.clearAll()
    vi.spyOn(redactionService, 'getSettings').mockReturnValue({
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      exemptLocalModels: false,
      failureMode: 'fail-closed'
    })
    vi.spyOn(redactionAuditService, 'enqueueRequestAudit').mockImplementation(() => {})
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.provider_registry.data'
        ? resolve('packages/provider-registry/data', file ?? '')
        : getPath(key, file)
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function seed(endpoint: EndpointType, modelId: string, adapterFamily: 'openai' | 'openai-compatible' = 'openai') {
    const providerId = 'redaction-test'
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        name: providerId,
        isEnabled: true,
        orderKey: 'a0',
        apiKeys: [{ id: 'key', key: 'aimock-key', isEnabled: true }],
        endpointConfigs: {
          [endpoint]: { baseUrl: ai.baseUrl, adapterFamily, dialect: { developerRole: true } }
        },
        defaultChatEndpoint: endpoint
      })
      .run()
    const id = `${providerId}::${modelId}` as const
    dbh.db
      .insert(userModelTable)
      .values({
        id,
        providerId,
        modelId,
        name: modelId,
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0',
        endpointTypes: [endpoint]
      })
      .run()
    return id
  }

  it.each(['gpt-5', 'gpt-6.2-sol'])(
    'redacts %s instructions and restores streamed text for the caller',
    async (model) => {
      const uniqueModelId = seed(ENDPOINT_TYPE.OPENAI_RESPONSES, model)
      ai.on({ model }, { content: 'Contact [CS_EMAIL_1]' })
      const deltas: string[] = []
      const result = await new AiService().runTextStreamRequest(
        'stream',
        {
          uniqueModelId,
          conversation: { id: 'responses' },
          system: 'Contact sys@example.test',
          prompt: 'Who?'
        },
        (delta) => deltas.push(delta)
      )
      expect(ai.wireRequests).toHaveLength(1)
      const { body } = ai.wireRequests[0]
      if (model === 'gpt-5') expect(body.instructions).toBe('Contact [CS_EMAIL_1]')
      else expect(body.input).toContainEqual({ role: 'developer', content: 'Contact [CS_EMAIL_1]' })
      expect(JSON.stringify(ai.wireRequests[0].body)).not.toContain('sys@example.test')
      expect(deltas.join('')).toBe('Contact sys@example.test')
      expect(result.text).toBe('Contact sys@example.test')
    }
  )

  it.each(['generate', 'stream'])('re-masks reasoning and tool credentials on the second %s request', async (mode) => {
    const model = 'reasoning-fixture'
    const uniqueModelId = seed(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, model, 'openai-compatible')
    const email = 'owner@example.test'
    const password = 'orchid demo 123'
    const reasoning = 'Check [CS_EMAIL_1]'
    const args = JSON.stringify({ password: '[CS_PASSWORD_1]' })
    ai.on({ model, hasToolResult: false }, { reasoning, toolCalls: [{ name: 'lookup', arguments: args }] })
    ai.on({ model, hasToolResult: true }, { content: 'Done for [CS_EMAIL_1]' })

    const execute = vi.fn(async (input: { password: string }) => ({ secret: input.password }))
    const request = {
      uniqueModelId,
      conversation: { id: 'lookup' },
      prompt: `Check ${email} with PASSWORD='${password}'`,
      callOverrides: {
        tools: {
          lookup: tool({ inputSchema: z.object({ password: z.string() }), execute })
        }
      }
    }
    const service = new AiService()
    const result =
      mode === 'stream'
        ? await service.runTextStreamRequest('lookup-stream', request, () => {})
        : await service.generateText(request)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0][0]).toEqual({ password })
    expect(result.text).toBe(`Done for ${email}`)
    expect(ai.wireRequests).toHaveLength(2)
    for (const { body } of ai.wireRequests) {
      expect(JSON.stringify(body)).not.toContain(email)
      expect(JSON.stringify(body)).not.toContain(password)
    }
    expect(ai.wireRequests[1].body.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          reasoning_content: reasoning,
          tool_calls: [expect.objectContaining({ function: { name: 'lookup', arguments: args } })]
        }),
        expect.objectContaining({ role: 'tool', content: JSON.stringify({ secret: '[CS_PASSWORD_1]' }) })
      ])
    )
    expect(redactionAuditService.enqueueRequestAudit).toHaveBeenCalledTimes(2)
    expect(vi.mocked(redactionAuditService.enqueueRequestAudit).mock.calls[0][0]).toMatchObject({ restoredCount: 2 })
  })

  it('redacts tool inputs and error payloads on follow-up and reopened chats without changing local arguments', async () => {
    const uniqueModelId = seed(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'gpt-4o')
    ai.on({ model: 'gpt-4o' }, { content: '[CS_EMAIL_1]' })
    const service = new AiService()
    const email = 'tool@example.test'
    const input = { people: [{ email }] }
    for (const id of ['first', 'reopened']) {
      const result = await service.generateText({
        uniqueModelId,
        conversation: { id },
        messages: [
          { role: 'user', content: 'Run lookup' },
          { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'one', toolName: 'lookup', input }] },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'one',
                toolName: 'lookup',
                output: { type: 'error-json', value: { email } }
              }
            ]
          }
        ]
      })
      expect.soft(result.text).toBe(email)
    }
    expect(input.people[0].email).toBe(email)
    expect(ai.wireRequests).toHaveLength(2)
    for (const { body } of ai.wireRequests) {
      const serialized = JSON.stringify(body)
      expect(serialized).not.toContain(email)
      expect(serialized.match(/\[CS_EMAIL_1\]/g)).toHaveLength(2)
    }
  })
})
