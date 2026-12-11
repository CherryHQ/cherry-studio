import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type * as PiImagesNode from '@earendil-works/pi-durable/images/node'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { readUIMessageStream, type TextStreamPart, type ToolSet, type UIMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { groupTable } from '@data/db/schemas/group'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { generateOrderKeyBetween } from '@data/services/utils/orderKey'
import type { AiSingleStepStreamInput, AiSingleStepStreamResult } from '@main/ai/AiService'
import { getShellEnv } from '@main/utils/shellEnv'
import type { CherryUIMessage } from '@shared/data/types/message'
import { ENDPOINT_TYPE, ModelSchema } from '@shared/data/types/model'
import { ProviderSchema } from '@shared/data/types/provider'

import { prepareDurableDesktop } from '../durableDesktop'
import type * as DurableSandbox from '../durableSandbox'
import { prepareDurableSandbox } from '../durableSandbox'
import { convertUiMessagesForEphemeralPi, createEphemeralPiDurableStreamSource } from '../ephemeralChunkStream'

const LIGHT_CHAT_DISABLED_TOOLS = ['bash', 'powershell', 'read', 'write', 'edit', 'codemode']

const perfHoisted = vi.hoisted(() => ({
  photonCalls: 0
}))

vi.mock('@main/utils/shellEnv', () => ({
  getShellEnv: vi.fn(async (): Promise<Record<string, string>> => ({ PATH: '/usr/bin:/bin' })),
  getPathFromEnvironment: vi.fn(() => undefined)
}))

vi.mock('../durableSandbox', async (original) => {
  const actual = await original<typeof DurableSandbox>()
  return {
    ...actual,
    prepareDurableSandbox: vi.fn(actual.prepareDurableSandbox)
  }
})

vi.mock('@earendil-works/pi-durable/images/node', async (original) => {
  const actual = await original<typeof PiImagesNode>()
  return {
    ...actual,
    createNodePhotonImages: vi.fn(async () => {
      perfHoisted.photonCalls += 1
      return actual.createNodePhotonImages()
    })
  }
})

class BreakpointTimeline {
  private readonly t0 = performance.now()
  private last = this.t0
  readonly marks: Array<{ stage: string; deltaMs: number; elapsedMs: number }> = []

  mark(stage: string): number {
    const now = performance.now()
    const deltaMs = Number((now - this.last).toFixed(2))
    const elapsedMs = Number((now - this.t0).toFixed(2))
    this.marks.push({ stage, deltaMs, elapsedMs })
    this.last = now
    return deltaMs
  }

  report(suiteName: string): void {
    const summary = this.marks.map((m) => `${m.stage}=${m.deltaMs}ms`).join(' | ')
    console.info(`[PERF:${suiteName}] ${summary} (total=${this.marks.at(-1)?.elapsedMs ?? 0}ms)`)
  }
}

const TEST_MODEL_ID = 'wire::default-model'

describe('Unified Agent & Ephemeral Pi-Durable Synthetic Scale & Breakpoint Tests', () => {
  const dbh = setupTestDatabase()
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-pi-perf-'))
    perfHoisted.photonCalls = 0
    vi.mocked(getShellEnv).mockClear()
    vi.mocked(prepareDurableSandbox).mockClear()

    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) => {
      if (key === 'feature.agents.command_parser_assets') return getPath(key, file)
      if (key === 'feature.agents.builtin') return path.resolve('resources/builtin-agents', file ?? '')
      if (key === 'feature.provider_registry.data') return path.resolve('packages/provider-registry/data', file ?? '')
      if (key.startsWith('feature.agents.')) return path.join(root, key, file ?? '')
      return getPath(key, file)
    })

    providerRegistryService.clearCache()
    MockApplicationUtils.setService('McpCatalogService', {
      listTools: () => [],
      warmToolsCache: async () => {},
      onToolsCacheUpdated: () => ({ dispose() {} })
    })
    MockApplicationUtils.setService('McpRuntimeService', {
      getConnectedServerInstructions: () => undefined,
      onCatalogChanged: () => ({ dispose() {} }),
      onResourceUpdated: () => ({ dispose() {} })
    })
    MockApplicationUtils.setService('ApiGatewayService', {
      getInternalGatewayOrigin: () => undefined,
      resolveInProcessAgentUsage: (arg: { sessionId: string }) => ({ agentSessionId: arg.sessionId })
    })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      getTurnTrustedNotifyChannels: () => undefined
    })
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', TEST_MODEL_ID)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.browser.agent_control.enabled', false)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', false)
    MockMainPreferenceServiceUtils.setPreferenceValue('agent.language', null)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.threshold_percent', 80)

    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'wire',
        name: 'Wire Provider',
        isEnabled: true,
        apiKeys: [{ id: 'k1', key: 'secret', isEnabled: true }],
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://openai.test/v1',
            adapterFamily: 'openai-compatible'
          }
        },
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: TEST_MODEL_ID,
        providerId: 'wire',
        modelId: 'default-model',
        name: 'Default Model',
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0'
      })
      .run()
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
    MockApplicationUtils.resetServices()
    providerRegistryService.clearCache()
    vi.restoreAllMocks()
  })

  it('seeds and queries 200 unified Agents (10 groups), 300 sessions, and 1500 messages within SQLite breakpoints', () => {
    const timeline = new BreakpointTimeline()
    const groupIds = Array.from({ length: 10 }, (_, idx) => `10000000-0000-4000-8000-${String(idx).padStart(12, '0')}`)
    let prevOrder: string | null = null
    dbh.db
      .insert(groupTable)
      .values(
        groupIds.map((id, idx) => {
          prevOrder = generateOrderKeyBetween(prevOrder, null)
          return { id, entityType: 'agent' as const, name: `Unified Group ${idx}`, orderKey: prevOrder }
        })
      )
      .run()
    timeline.mark('seed_10_groups')

    const lightIds: string[] = []
    for (let i = 0; i < 200; i++) {
      const id = `agent-scale-${String(i).padStart(4, '0')}`
      const groupId = groupIds[i % groupIds.length]
      if (i % 2 === 0) {
        agentService.createAgentWithId(id, {
          type: 'pi-durable',
          name: `Light Assistant ${i}`,
          instructions: `Respond briefly #${i}`,
          description: `Mapped light chat ${i}`,
          model: TEST_MODEL_ID,
          groupId,
          mcps: [],
          knowledgeBaseIds: [],
          disabledTools: [...LIGHT_CHAT_DISABLED_TOOLS],
          configuration: {
            avatar: '✨',
            prompt_mode: 'instructions-only',
            temperature: 0.45,
            enable_temperature: true,
            max_tool_calls: 12,
            enable_max_tool_calls: true,
            language: 'English',
            context_settings: { maxMessages: 24, compress: { thresholdPercent: 75 } }
          }
        })
        lightIds.push(id)
      } else {
        agentService.createAgentWithId(id, {
          type: 'pi-durable',
          name: `Composed Agent ${i}`,
          model: TEST_MODEL_ID,
          groupId,
          instructions: `Full agent #${i}`,
          configuration: { avatar: '🛠️', prompt_mode: 'composed' }
        })
      }
    }
    timeline.mark('seed_200_agents')

    const listedAll = agentService.listAgents({ limit: 250 })
    timeline.mark('listAgents_200')
    expect(listedAll.total).toBeGreaterThanOrEqual(200)

    const searched = agentService.listAgents({ search: 'Light Assistant 19', limit: 20 })
    timeline.mark('searchAgents')
    expect(searched.agents.some((a) => a.name.includes('Light Assistant 19'))).toBe(true)

    const sampleLight = agentService.getAgent(lightIds[5])
    timeline.mark('getAgent_single')
    expect(sampleLight).toMatchObject({
      disabledTools: [...LIGHT_CHAT_DISABLED_TOOLS],
      configuration: {
        avatar: '✨',
        prompt_mode: 'instructions-only',
        language: 'English',
        enable_temperature: true,
        temperature: 0.45,
        enable_max_tool_calls: true,
        max_tool_calls: 12,
        context_settings: { maxMessages: 24, compress: { thresholdPercent: 75 } }
      }
    })

    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const sessionIds: string[] = []
    for (let s = 0; s < 300; s++) {
      const session = agentSessionService.create({
        agentId: lightIds[s % lightIds.length],
        name: `Session ${s}`,
        workspace: { type: 'user', workspaceId: workspace.id }
      })
      sessionIds.push(session.id)
      for (let m = 0; m < 5; m++) {
        agentSessionMessageService.saveMessage({
          sessionId: session.id,
          message: {
            id: randomUUID(),
            role: m % 2 === 0 ? 'user' : 'assistant',
            status: 'success',
            data: { parts: [{ type: 'text', text: `Synthetic turn ${s}:${m}` }] }
          }
        })
      }
    }
    timeline.mark('seed_300_sessions_1500_msgs')

    const pagedSessions = agentSessionService.listByCursor({ scope: 'ordinary', limit: 50 })
    timeline.mark('listSessions_page50')
    expect(pagedSessions.items).toHaveLength(50)
    expect(pagedSessions.nextCursor).toBeTruthy()

    timeline.report('SQLite_200Agents_300Sessions_1500Msgs')
  })

  it('prunes Photon WASM, coding-tools, and duplicate snapshot on Light-Chat prepareDurableDesktop', async () => {
    const timeline = new BreakpointTimeline()
    const workspace = agentWorkspaceService.findOrCreateByPath(root)
    const getSessionSpy = vi.spyOn(agentSessionService, 'getById')

    const lightAgent = agentService.createAgentWithId('light-pruned-agent', {
      type: 'pi-durable',
      name: 'Light Pruned',
      model: TEST_MODEL_ID,
      disabledTools: [...LIGHT_CHAT_DISABLED_TOOLS],
      configuration: { prompt_mode: 'instructions-only' }
    })
    const composedAgent = agentService.createAgentWithId('composed-baseline-agent', {
      type: 'pi-durable',
      name: 'Composed Full',
      model: TEST_MODEL_ID,
      disabledTools: [],
      configuration: { prompt_mode: 'composed' }
    })
    const lightSession = agentSessionService.create({
      agentId: lightAgent.id,
      name: 'Light Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const composedSession = agentSessionService.create({
      agentId: composedAgent.id,
      name: 'Composed Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    timeline.mark('setup')

    getSessionSpy.mockClear()
    const lightCold = await prepareDurableDesktop(
      { sessionId: lightSession.id, agentId: lightAgent.id, modelId: TEST_MODEL_ID },
      () => {}
    )
    timeline.mark('light_cold')
    try {
      expect(getSessionSpy).toHaveBeenCalledTimes(1)
      expect(perfHoisted.photonCalls).toBe(0)
      expect(getShellEnv).not.toHaveBeenCalled()
      expect(prepareDurableSandbox).not.toHaveBeenCalled()
      const installedNames = lightCold.registry
        .snapshot()
        .installed()
        .map((ext) => ext.name)
      expect(installedNames).not.toContain('coding-tools')
    } finally {
      await lightCold.close()
    }

    getSessionSpy.mockClear()
    const lightWarm = await prepareDurableDesktop(
      { sessionId: lightSession.id, agentId: lightAgent.id, modelId: TEST_MODEL_ID },
      () => {}
    )
    timeline.mark('light_warm')
    try {
      expect(getSessionSpy).toHaveBeenCalledTimes(1)
      expect(perfHoisted.photonCalls).toBe(0)
    } finally {
      await lightWarm.close()
    }

    getSessionSpy.mockClear()
    const composedWarm = await prepareDurableDesktop(
      { sessionId: composedSession.id, agentId: composedAgent.id, modelId: TEST_MODEL_ID },
      () => {}
    )
    timeline.mark('composed_warm')
    try {
      expect(getSessionSpy).toHaveBeenCalledTimes(1)
      expect(perfHoisted.photonCalls).toBe(1)
      const installedNames = composedWarm.registry
        .snapshot()
        .installed()
        .map((ext) => ext.name)
      expect(installedNames).toContain('coding-tools')
    } finally {
      await composedWarm.close()
    }

    timeline.report('prepareDurableDesktop_LightVsComposed')
  })

  it('handles 200 seeded turns, 2 MB base64 image, and 500 streaming deltas with O(1) parsing & cursor', async () => {
    const timeline = new BreakpointTimeline()

    const provider = ProviderSchema.parse({
      id: 'wire',
      name: 'Wire Provider',
      isEnabled: true,
      apiKeys: [],
      authType: 'api-key',
      settings: {},
      reportsActualCost: false,
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://openai.test/v1',
          adapterFamily: 'openai-compatible'
        }
      }
    })
    const model = ModelSchema.parse({
      id: TEST_MODEL_ID,
      providerId: 'wire',
      name: 'Default Model',
      capabilities: [],
      isEnabled: true,
      isHidden: false,
      supportsStreaming: true
    })

    const twoMbBase64 = 'A'.repeat(2 * 1024 * 1024)
    const twoMbDataUrl = `data:image/png;base64,${twoMbBase64}`
    const history: UIMessage[] = []
    for (let i = 0; i < 100; i++) {
      history.push({ id: `u-${i}`, role: 'user', parts: [{ type: 'text', text: `User turn ${i}` }] })
      history.push({ id: `a-${i}`, role: 'assistant', parts: [{ type: 'text', text: `Assistant reply ${i}` }] })
    }
    history.push({
      id: 'u-final',
      role: 'user',
      parts: [
        { type: 'text', text: 'Inspect this 2MB screenshot' },
        { type: 'file', mediaType: 'image/png', url: twoMbDataUrl }
      ]
    })
    timeline.mark('build_200turns_2mb')

    const twoMbUserOnly: UIMessage[] = [
      { id: 'u', role: 'user', parts: [{ type: 'file', mediaType: 'image/png', url: twoMbDataUrl }] }
    ]
    for (let i = 0; i < 100; i++) {
      const parsedPrompt = convertUiMessagesForEphemeralPi(twoMbUserOnly)
      if (!parsedPrompt || !Array.isArray(parsedPrompt.prompt) || parsedPrompt.prompt[0]?.type !== 'image') {
        throw new Error('Unexpected 2MB base64 image conversion failure')
      }
    }
    timeline.mark('parse_2mb_url_100x')
    expect(
      convertUiMessagesForEphemeralPi([
        {
          id: 'u',
          role: 'user',
          parts: [{ type: 'file', mediaType: 'text/plain', url: 'data:text/plain;base64,QUJD' }]
        }
      ])
    ).toBeNull()
    expect(
      convertUiMessagesForEphemeralPi([
        { id: 'u', role: 'user', parts: [{ type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,' }] }
      ])
    ).toBeNull()

    const converted = convertUiMessagesForEphemeralPi(history)
    timeline.mark('convert_200turns')
    expect(converted).not.toBeNull()
    expect(converted!.seedMessages).toHaveLength(200)
    expect(Array.isArray(converted!.prompt)).toBe(true)

    const deltaParts: Array<TextStreamPart<ToolSet>> = [{ type: 'start' }]
    deltaParts.push({ type: 'reasoning-start', id: 'r-0' })
    for (let i = 0; i < 250; i++) {
      deltaParts.push({ type: 'reasoning-delta', id: 'r-0', text: `R${i};` })
    }
    deltaParts.push({ type: 'reasoning-end', id: 'r-0' })
    deltaParts.push({ type: 'text-start', id: 't-0' })
    for (let i = 0; i < 250; i++) {
      deltaParts.push({ type: 'text-delta', id: 't-0', text: `T${i};` })
    }
    deltaParts.push({ type: 'text-end', id: 't-0' })
    deltaParts.push({
      type: 'finish',
      finishReason: 'stop',
      rawFinishReason: 'stop',
      totalUsage: {
        inputTokens: 4096,
        outputTokens: 500,
        totalTokens: 4596,
        inputTokenDetails: { noCacheTokens: 4096, cacheReadTokens: 0, cacheWriteTokens: 0 },
        outputTokenDetails: { textTokens: 250, reasoningTokens: 250 }
      }
    } as unknown as TextStreamPart<ToolSet>)

    const capturedRequests: AiSingleStepStreamInput[] = []
    MockApplicationUtils.setService('AiService', {
      streamSingleStep: async (input: AiSingleStepStreamInput): Promise<AiSingleStepStreamResult> => {
        capturedRequests.push(input)
        return {
          fullStream: {
            async *[Symbol.asyncIterator]() {
              for (const part of deltaParts) yield part
            }
          },
          endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          adapter: 'openai-compatible',
          providerOptionsKey: 'openai',
          replayRouteId: 'openai::wire::default-model',
          requiresPlainToolReasoning: false
        }
      }
    })

    const source = await createEphemeralPiDurableStreamSource({
      sessionId: 'stress-temp-200',
      messageId: 'stress-msg-1',
      provider,
      model,
      instructions: 'Be exact.',
      effectiveLanguage: 'English',
      seedMessages: converted!.seedMessages,
      prompt: converted!.prompt
    })
    timeline.mark('open_ephemeral_stream')
    if (source.kind !== 'chunks') throw new Error('Expected chunks source')

    const messages: CherryUIMessage[] = []
    for await (const msg of readUIMessageStream<CherryUIMessage>({ stream: source.stream })) {
      messages.push(msg)
    }
    timeline.mark('consume_500_deltas')

    const finalMsg = messages.at(-1)!
    const reasoningPart = finalMsg.parts.find((p) => p.type === 'reasoning') as { text: string } | undefined
    const textPart = finalMsg.parts.find((p) => p.type === 'text') as { text: string } | undefined
    expect(reasoningPart?.text).toContain('R0;')
    expect(reasoningPart?.text).toContain('R249;')
    expect(textPart?.text).toContain('T0;')
    expect(textPart?.text).toContain('T249;')
    expect(capturedRequests).toHaveLength(1)
    expect(capturedRequests[0].messages).toHaveLength(201)
    expect(fs.readdirSync(root)).toEqual([])

    timeline.report('Ephemeral_200Turns_2MBImage_500Deltas')
  })
})
