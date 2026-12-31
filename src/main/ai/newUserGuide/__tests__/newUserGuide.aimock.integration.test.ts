import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { CherryAssistantSeeder } from '@data/db/seeding/seeders/cherryAssistantSeeder'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { AgentSessionRuntimeService } from '@main/ai/agentSession/AgentSessionRuntimeService'
import { AiService } from '@main/ai/AiService'
import type * as AgentMcpServers from '@main/ai/runtime/agentMcpServers'
import { PiDurableRuntimeDriver } from '@main/ai/runtime/piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import type { StreamListener } from '@main/ai/streamManager/types'
import type * as CustomFetch from '@main/ai/utils/customFetch'
import { BaseService } from '@main/core/lifecycle'
import type { ApiGatewayService } from '@main/features/apiGateway/ApiGatewayService'
import { createGatewayObjectTransports } from '@main/features/apiGateway/objectStream'
import { t } from '@main/i18n'
import type * as ShellEnv from '@main/utils/shellEnv'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import { NewUserGuideService } from '../NewUserGuideService'

// The built-in MCP servers need services that have nothing to do with the history that is sent.
vi.mock('@main/ai/runtime/agentMcpServers', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentMcpServers>()),
  buildAgentMcpServers: () => ({})
}))
vi.mock('@main/ai/utils/customFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof CustomFetch>()),
  customFetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init)
}))
vi.mock('@main/services/communityConfig', () => ({ getCommunityConfigs: async () => ({}) }))
vi.mock('@main/utils/shellEnv', async (importOriginal) => ({
  ...(await importOriginal<typeof ShellEnv>()),
  getShellEnv: async () => ({ ...process.env }),
  getPathFromEnvironment: () => process.env.PATH
}))

const nothing = { dispose: () => {} }

describe('the first send after the preset lines (@copilotkit/aimock)', () => {
  const dbh = setupTestDatabase()
  let isProviderDown: boolean
  const ai = setupAiPipeline({
    wireTap: () =>
      isProviderDown
        ? Response.json({ error: { message: 'No quota left', type: 'quota_error' } }, { status: 400 })
        : undefined
  })
  let root: string
  let manager: AiStreamManager
  let runtime: AgentSessionRuntimeService
  let sessionId: string

  beforeEach(async () => {
    isProviderDown = false
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cherry-new-user-guide-')))
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.mocked(application.getPath).mockImplementation((key, file) => {
      if (key.startsWith('feature.provider_registry') || key.startsWith('feature.agents.builtin'))
        return getPath(key, file)
      const directory = join(root, key)
      mkdirSync(directory, { recursive: true })
      return file ? join(directory, file) : directory
    })
    BaseService.resetInstances()
    runtimeDriverRegistry.clearForTest()
    runtimeDriverRegistry.register(new PiDurableRuntimeDriver())
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'demo',
        name: 'Demo',
        isEnabled: true,
        orderKey: 'a0',
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: ai.baseUrl } },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'demo::tools',
        providerId: 'demo',
        modelId: 'tools',
        name: 'Tools',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
        contextWindow: 200_000,
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    new CherryAssistantSeeder().run(dbh.db)
    dbh.db.update(agentTable).set({ model: 'demo::tools' }).run()
    sessionId = agentSessionService.getLatestActive()!.id

    MockApplicationUtils.setService('McpCatalogService', { listTools: () => [], onToolsCacheUpdated: () => nothing })
    MockApplicationUtils.setService('ApiGatewayService', {
      createAgentObjectTransports: (input: Parameters<ApiGatewayService['createAgentObjectTransports']>[0]) =>
        createGatewayObjectTransports({
          requestHeaders: new Headers(),
          agentContext: {
            agentSessionId: input.sessionId,
            replayRouteId: input.replayRouteId,
            reasoningEffort: input.reasoningEffort ?? 'default',
            fastMode: false,
            resolveUsage: () => undefined
          }
        })
    })
    manager = new AiStreamManager()
    MockApplicationUtils.setService('AiStreamManager', manager)
    MockApplicationUtils.setService('AiService', new AiService())
    runtime = new AgentSessionRuntimeService()
    MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
    await manager._doInit()
  })

  afterEach(async () => {
    await runtime._doStop()
    await manager._doStop()
    MockApplicationUtils.resetServices()
    rmSync(root, { recursive: true, force: true })
  })

  it('gives the model the preset lines without a handoff notice, also when it is tried again after a failure', async () => {
    const guide = new NewUserGuideService()
    MockApplicationUtils.setService('NewUserGuideService', guide)
    await guide._doInit()
    await guide.prepare()
    await guide.greet(sessionId)
    await guide.choose(sessionId, guide.getView(sessionId)!.step, 'tidy')
    const subscriber: StreamListener = {
      id: 'window',
      onChunk: vi.fn(),
      onDone: vi.fn(),
      onPaused: vi.fn(),
      onError: vi.fn(),
      isAlive: () => true
    }
    const send = async (text: string) => {
      await manager.dispatch(subscriber, {
        trigger: 'submit-message',
        topicId: buildAgentSessionTopicId(sessionId),
        userMessageParts: [{ type: 'text', text }]
      })
      return vi.waitFor(() => {
        const [reply, message] = agentSessionMessageService.listSessionMessages(sessionId, { limit: 2 }).items
        expect(reply).toMatchObject({ role: 'assistant', status: expect.not.stringMatching('pending') })
        expect(message.data.parts).toEqual([{ type: 'text', text }])
        return reply
      }, 20_000)
    }
    const presetLines = [t('new_user_guide.greeting'), t('new_user_guide.choice.tidy'), t('new_user_guide.reply.tidy')]
    // The history is JSON in a JSON body, so a line break in a preset line arrives escaped.
    const timesSent = (line: string) =>
      JSON.stringify(ai.wireRequests.at(-1)?.body.messages).replace(/\\+n/g, '\n').split(line).length - 1

    isProviderDown = true
    expect((await send('Tidy this folder.')).status).toBe('error')
    expect(ai.wireRequests).toHaveLength(1)
    expect(presetLines.map(timesSent)).toEqual([1, 1, 1])

    isProviderDown = false
    ai.on({ model: 'tools' }, { content: 'Here is the plan.' })
    const reply = await send('Once more, please.')
    expect(reply).toMatchObject({ status: 'success', data: { parts: [{ type: 'text', text: 'Here is the plan.' }] } })
    expect(ai.wireRequests).toHaveLength(2)
    expect(presetLines.map(timesSent)).toEqual([1, 1, 1])
    expect(timesSent('Once more, please.')).toBe(1)
  }, 60_000)
})
