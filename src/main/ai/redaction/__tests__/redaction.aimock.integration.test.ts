import { resolve } from 'node:path'

import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { InvalidToolInputError, tool } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { createCompressionAdapter } from '@cherrystudio/ai-core'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import '@data/services/ProviderRegistryService'
import { aiUsageRecordService } from '@data/services/AiUsageRecordService'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { redactionAuditService } from '@data/services/RedactionAuditService'
import { AiService } from '@main/ai/AiService'
import { resolveCompressionModel } from '@main/ai/contextBuild/resolveCompressionModel'
import { buildAgentParams } from '@main/ai/runtime/aiSdk'
import { BaseService } from '@main/core/lifecycle'
import { ENDPOINT_TYPE, type EndpointType, MODEL_CAPABILITY } from '@shared/data/types/model'
import { DEFAULT_REDACTION_SETTINGS } from '@shared/data/types/redaction'

import { RedactionBlockedError, redactionService } from '../RedactionService'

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

  it('protects the compression provider request and restores the summary in the original session', async () => {
    const model = 'compressor'
    const id = seed(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, model, 'openai-compatible')
    const conversation = { id: 'chat', topicId: 'topic' }
    const email = 'owner@example.test'
    const password = 'orchid demo 123'
    ai.on({ model }, { content: '[CS_EMAIL_1] [CS_PASSWORD_1]' })
    const descriptor = await resolveCompressionModel(id, conversation)
    const summarize = createCompressionAdapter(descriptor!.languageModel)
    const result = await summarize([
      { role: 'user', content: email },
      { role: 'tool', tool_call_id: 'lookup', content: JSON.stringify({ password }) }
    ])

    expect(ai.wireRequests).toHaveLength(1)
    const wire = JSON.stringify(ai.wireRequests[0].body)
    expect(wire).not.toContain(email)
    expect(wire).not.toContain(password)
    expect(wire).toContain('[CS_EMAIL_1]')
    expect(wire).toContain('[CS_PASSWORD_1]')
    expect(result).toBe(`${email} ${password}`)
    expect(redactionAuditService.enqueueRequestAudit).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'topic', providerId: 'redaction-test', modelId: model, restoredCount: 2 })
    )
  })

  it('applies the configured compressor exemption to the actual destination', async () => {
    const model = 'trusted-compressor'
    const id = seed(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, model)
    vi.mocked(redactionService.getSettings).mockReturnValue({ ...redactionService.getSettings(), exemptModelIds: [id] })
    ai.on({ model }, { content: 'Summary' })
    const descriptor = await resolveCompressionModel(id, { id: 'chat' })
    await createCompressionAdapter(descriptor!.languageModel)([{ role: 'user', content: 'owner@example.test' }])
    expect(JSON.stringify(ai.wireRequests[0].body)).toContain('owner@example.test')
    expect(redactionAuditService.enqueueRequestAudit).not.toHaveBeenCalled()
  })

  it.each(['generate', 'stream'])(
    're-masks restored invalid arguments on the separate %s repair request',
    async (mode) => {
      const model = 'repair-fixture'
      const uniqueModelId = seed(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, model, 'openai-compatible')
      const usage = vi.spyOn(aiUsageRecordService, 'recordInvocation')
      const email = 'owner@example.test'
      const password = 'orchid "demo" 123'
      const args = { email: '[CS_EMAIL_1]', password: '[CS_PASSWORD_1]' }
      ai.on(
        { model, hasToolResult: false, toolName: 'lookup' },
        {
          toolCalls: [{ name: 'lookup', arguments: JSON.stringify(args) }]
        }
      )
      ai.on({ model, predicate: ({ tools }) => !tools?.length }, { content: JSON.stringify({ ...args, count: 1 }) })
      ai.on({ model, hasToolResult: true }, { content: 'Done' })

      const inputSchema = z.object({ email: z.string(), password: z.string(), count: z.number() })
      const execute = vi.fn(async (input: z.infer<typeof inputSchema>) => ({ count: input.count }))
      const request = {
        uniqueModelId,
        conversation: { id: 'repair' },
        prompt: `Check ${email} with PASSWORD='${password}'`,
        requestOptions: { headers: { 'x-repair-session': 'session' } },
        callOverrides: { tools: { lookup: tool({ inputSchema, execute }) } }
      }
      const service = new AiService()
      if (mode === 'stream') await service.runTextStreamRequest('repair-stream', request, () => {})
      else await service.generateText(request)

      expect(ai.wireRequests).toHaveLength(3)
      for (const { body } of ai.wireRequests) {
        expect(JSON.stringify(body)).not.toContain(email)
        expect(JSON.stringify(body)).not.toContain('orchid')
      }
      expect(JSON.stringify(ai.wireRequests[1].body.messages)).toContain('[CS_PASSWORD_1]')
      expect(ai.requests[1].headers['x-repair-session']).toBe('session')
      expect(execute).toHaveBeenCalledTimes(1)
      expect(execute.mock.calls[0][0]).toEqual({ email, password, count: 1 })
      expect(usage).toHaveBeenCalledTimes(3)
      expect(redactionAuditService.enqueueRequestAudit).toHaveBeenCalledTimes(3)
      expect(vi.mocked(redactionAuditService.enqueueRequestAudit).mock.calls[1][0]).toMatchObject({
        sessionId: 'repair',
        providerId: 'redaction-test',
        modelId: model,
        restoredCount: 2
      })
    }
  )

  it('blocks both secondary executors before HTTP on an incomplete strict scan', async () => {
    const model = 'strict-fixture'
    const uniqueModelId = seed(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, model, 'openai-compatible')
    const conversation = { id: 'strict' }
    const text = 'a@unit.test '.repeat(5001)
    const descriptor = await resolveCompressionModel(uniqueModelId, conversation)
    const summarize = createCompressionAdapter(descriptor!.languageModel)
    await expect(summarize([{ role: 'user', content: text }])).rejects.toThrow(RedactionBlockedError)

    const { options } = await buildAgentParams({
      provider: providerService.getByProviderId('redaction-test'),
      model: modelService.getByKey('redaction-test', model),
      request: { uniqueModelId, conversation },
      signal: undefined
    })
    const input = JSON.stringify({ text })
    const repaired = await options.repairToolCall!({
      toolCall: { type: 'tool-call', toolCallId: 'call', toolName: 'lookup', input },
      tools: { lookup: { inputSchema: z.object({ required: z.number() }) } },
      inputSchema: async () => ({ type: 'object', properties: { required: { type: 'number' } } }),
      error: new InvalidToolInputError({ toolName: 'lookup', toolInput: input, cause: new Error('missing') }),
      messages: [],
      system: undefined
    })
    expect(repaired).toBeNull()
    expect(ai.wireRequests).toHaveLength(0)
  })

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

  it('masks expanded rules on the wire, restores replies and preserves local tool data', async () => {
    const uniqueModelId = seed(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'gpt-4o')
    const service = new AiService()
    const input = { 密码: 'orchid-demo', imei: '490154203237518', qq: '12345678', cookie: 'sid=orchid-sample' }
    const phone = '138-1234-5678'
    const message = '联系 ' + phone + '，地址 [2001:db8::10]，订单 AB123456'
    ai.on({ model: 'gpt-4o' }, { content: '[CS_PHONE_1] [CS_PASSWORD_1]' })
    const result = await service.generateText({
      uniqueModelId,
      conversation: { id: 'extended' },
      messages: [
        { role: 'user', content: message },
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'one', toolName: 'lookup', input }] },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'one',
              toolName: 'lookup',
              output: { type: 'json', value: { qq: input.qq } }
            }
          ]
        }
      ]
    })
    const wire = JSON.stringify(ai.wireRequests[0].body)
    for (const value of [phone, '2001:db8::10', ...Object.values(input), 'orchid-sample'])
      expect(wire).not.toContain(value)
    expect(wire).toContain('AB123456')
    expect(wire.match(/\[CS_ACCOUNT_1\]/g)).toHaveLength(2)
    expect(wire).toContain('sid=[CS_TOKEN_1]')
    expect(wire).toContain('[CS_CUSTOM_1]')
    expect(wire).toContain('[CS_IP_1]')
    expect(wire).toContain('[CS_PHONE_1]')
    expect(wire).toContain('[CS_PASSWORD_1]')
    expect(result.text).toBe(phone + ' orchid-demo')
    expect(input).toEqual({ 密码: 'orchid-demo', imei: '490154203237518', qq: '12345678', cookie: 'sid=orchid-sample' })
  })
})
