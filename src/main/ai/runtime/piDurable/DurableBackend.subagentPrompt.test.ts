import { mkdirSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import {
  assistantReply,
  createTestBinding,
  MODEL,
  respondingModel,
  subagentCall,
  tempDir
} from '@test-helpers/piTestSupport'
import { v7 as uuid } from 'uuid'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import type { ToolGuardInteractionState } from '@main/ai/toolApproval/toolGuards'
import { getShellEnv } from '@main/utils/shellEnv'
import { CHERRY_SUPPORT_AGENT_ID } from '@shared/ai/builtinAgent'
import type { AgentConfiguration } from '@shared/data/api/schemas/agents'
import { ModelSchema, type UniqueModelId } from '@shared/data/types/model'
import { ProviderSchema } from '@shared/data/types/provider'

import type * as AgentMcpServers from '../agentMcpServers'
import { runtimeDriverRegistry } from '../registry'
import type { AgentRuntimeConnectInput, AgentRuntimeEvent } from '../types'
import type { PiConnectionSnapshot } from './piConnectionSignature'
import type { PiDurableRuntimeConnection } from './PiDurableRuntimeConnection'
import { PiDurableRuntimeDriver } from './PiDurableRuntimeDriver'

const MODEL_ID: UniqueModelId = 'test::test-model'
const DEEPSEEK_MODEL_ID: UniqueModelId = 'test::deepseek-chat'

const mocks = vi.hoisted(() => ({
  capture: vi.fn(),
  binding: vi.fn(),
  mcpServers: vi.fn(),
  catalog: vi.fn(),
  interaction: vi.fn<() => ToolGuardInteractionState>(),
  adopt: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory, defaultServiceInstances } = await import('@test-mocks/main/application')
  const overrides = {
    DbService: defaultServiceInstances.DbService,
    ApiGatewayService: {
      captureAgentSessionUsage: () => ({ headers: {}, release: () => {} }),
      ensureInternalGateway: async () => {
        throw new Error('Pi Durable must start without an internal HTTP listener')
      },
      getAgentSessionUsageHeaders: () => ({})
    },
    McpCatalogService: { listTools: mocks.catalog, onToolsCacheUpdated: () => ({ dispose() {} }) },
    SandboxService: { probe: async () => ({ status: 'unavailable', requirements: [], checks: [] }) },
    McpRuntimeService: {
      getConnectedServerInstructions: () => undefined,
      onCatalogChanged: () => ({ dispose() {} }),
      onResourceUpdated: () => ({ dispose() {} })
    },
    AgentSessionRuntimeService: {
      getInteractionState: mocks.interaction,
      adoptDurableConnection: mocks.adopt,
      getTurnTrustedNotifyChannels: () => undefined
    }
  }
  return mockApplicationFactory(overrides)
})

vi.mock('./piConnectionSignature', () => ({
  capturePiConnectionSnapshot: mocks.capture,
  PiInvalidConnectionSnapshotError: class extends Error {}
}))

vi.mock('./gatewayModelBinding', () => ({ createPiGatewayModelBinding: mocks.binding }))
vi.mock('@main/ai/runtime/agentMcpServers', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentMcpServers>()),
  buildAgentMcpServers: mocks.mcpServers
}))
vi.mock('@main/utils/shellEnv', () => ({
  getShellEnv: vi.fn(async (): Promise<Record<string, string>> => ({})),
  getPathFromEnvironment: () => undefined
}))

describe('Pi Durable subagent system prompt isolation', () => {
  const dbh = setupTestDatabase()
  let directory: string
  let workspaceDir: string
  let skillDir: string
  let driver: PiDurableRuntimeDriver
  const connections: PiDurableRuntimeConnection[] = []

  const PARENT_INSTRUCTIONS = 'PARENT_SYSTEM_MARKER: Introduce yourself to the user and clarify requirements.'
  const SOUL_MARKER = 'SOUL_PERSONA_MARKER: Speak like a pirate.'
  const USER_MARKER = 'USER_PROFILE_MARKER: User prefers brief summaries.'
  const FACT_MARKER = 'FACT_MEMORY_MARKER: Project codename is Aurora.'
  const PROJECT_CONTEXT_MARKER = 'WORKSPACE_AGENTS_MARKER: Use pnpm for all commands.'
  const SKILL_MARKER = 'SKILL_CATALOG_MARKER: Release checklist skill.'
  const MCP_INSTRUCTIONS_MARKER = 'MCP_SERVER_MARKER: Call docs_lookup before answering.'

  beforeEach(async () => {
    driver = new PiDurableRuntimeDriver()
    runtimeDriverRegistry.register(driver)
    vi.mocked(getShellEnv).mockReset().mockResolvedValue({})
    mocks.interaction.mockReturnValue({ currentTurn: 'interactive', userResponse: 'stream' })
    mocks.adopt.mockReset()
    mocks.mcpServers.mockReturnValue({})
    mocks.catalog.mockReturnValue([])

    directory = await realpath(tempDir('durable-subagent-prompt'))
    workspaceDir = join(directory, 'workspace')
    skillDir = join(directory, 'skills', 'release-checklist')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(workspaceDir, 'AGENTS.md'), PROJECT_CONTEXT_MARKER)
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---\nname: release-checklist\ndescription: "${SKILL_MARKER}"\n---\n\nRun checks.`
    )

    vi.mocked(application.getPath).mockImplementation((key, file) => {
      if (key === 'feature.agents.builtin') return join(process.cwd(), 'resources/builtin-agents', file ?? '')
      const dir = join(directory, key)
      if (key !== 'feature.agents.pi.sessions') mkdirSync(dir, { recursive: true })
      return file ? join(dir, file) : dir
    })

    dbh.db.insert(userProviderTable).values({ providerId: 'test', name: 'Test', isEnabled: true, orderKey: 'a0' }).run()
    for (const [id, rawId] of [
      [MODEL_ID, 'test-model'],
      [DEEPSEEK_MODEL_ID, 'deepseek-chat']
    ] as const) {
      dbh.db
        .insert(userModelTable)
        .values({
          id,
          providerId: 'test',
          modelId: rawId,
          name: rawId,
          capabilities: ['function-call'],
          supportsStreaming: true,
          isEnabled: true,
          orderKey: 'a0'
        })
        .run()
    }
  })

  afterEach(async () => {
    try {
      runtimeDriverRegistry.clearForTest()
      for (const connection of connections.splice(0)) await connection.close()
    } finally {
      vi.restoreAllMocks()
    }
  })

  async function runParentAndSubagent({
    agentId = uuid(),
    configuration = { permission_mode: 'bypassPermissions' },
    fork = false,
    modelId = MODEL_ID,
    taskRunResult = false
  }: {
    agentId?: string
    configuration?: AgentConfiguration
    fork?: boolean
    modelId?: UniqueModelId
    taskRunResult?: boolean
  }) {
    const workspaceId = uuid()
    const sessionId = uuid()

    dbh.db
      .insert(agentTable)
      .values({
        id: agentId,
        name: 'Parent Agent',
        type: 'pi-durable',
        model: modelId,
        instructions: PARENT_INSTRUCTIONS,
        configuration,
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Work', path: workspaceDir, type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId, workspaceId, name: 'Primary', orderKey: 'a0' })
      .run()

    const agentDataDir = join(application.getPath('feature.agents.data'), agentId)
    mkdirSync(join(agentDataDir, 'memory'), { recursive: true })
    writeFileSync(join(agentDataDir, 'SOUL.md'), SOUL_MARKER)
    writeFileSync(join(agentDataDir, 'USER.md'), USER_MARKER)
    writeFileSync(join(agentDataDir, 'memory', 'FACT.md'), FACT_MARKER)

    const rawModelId = modelId.split('::')[1]
    const { builtinMcpContext } = await vi.importActual<typeof AgentMcpServers>('../agentMcpServers')
    const snapshot: PiConnectionSnapshot = {
      get builtinMcp() {
        return builtinMcpContext(this.agent, [], {
          sourceChannel: this.linkedChannel,
          channels: [],
          allowAnyOwnedChannel: false
        })
      },
      agent: { ...agentService.getAgent(agentId)!, model: modelId },
      session: agentSessionService.getById(sessionId),
      model: ModelSchema.parse({
        id: modelId,
        providerId: 'test',
        name: rawModelId,
        capabilities: ['function-call'],
        supportsStreaming: true,
        isEnabled: true,
        isHidden: false
      }),
      provider: ProviderSchema.parse({
        id: 'test',
        name: 'Provider',
        settings: {},
        reportsActualCost: false,
        apiKeys: [],
        authType: 'api-key',
        isEnabled: true
      }),
      additionalSkillPaths: [skillDir],
      mcpServerSnapshots: new Map(),
      linkedChannel: null,
      effectiveLanguage: 'English',
      mcpInstructions: MCP_INSTRUCTIONS_MARKER,
      taskRunResult,
      signature: 'frozen'
    }
    mocks.capture.mockResolvedValue(snapshot)

    let rootSessionId = ''
    let parentSystemPrompt = ''
    let childSystemPrompt = ''
    const calls = { parent: 0, child: 0 }
    const script = respondingModel((call) => {
      rootSessionId ||= call.sessionId!
      calls[call.sessionId === rootSessionId ? 'parent' : 'child'] += 1
      if (call.sessionId !== rootSessionId) {
        childSystemPrompt = call.systemPrompt
        return assistantReply('child report')
      }
      if (!parentSystemPrompt) parentSystemPrompt = call.systemPrompt
      if (!call.messages.some((entry) => entry.role === 'toolResult')) {
        return assistantReply(
          [subagentCall('spawn-1', { description: 'inspect workspace', prompt: 'Report your findings.', fork })],
          'toolUse'
        )
      }
      return assistantReply('parent summary')
    })

    mocks.binding.mockImplementation(async (next: AgentRuntimeConnectInput, _provider, _model, _usage, shared) => {
      const boundModel = { ...MODEL, id: rawModelId, provider: next.sessionId }
      if (!shared) return createTestBinding({ model: boundModel, stream: (m, c, o) => script.model(m, c, o) })
      shared.registerProvider(boundModel.provider, {
        api: boundModel.api,
        apiKey: 'fixture',
        baseUrl: boundModel.baseUrl,
        models: [boundModel],
        streamSimple: (m, c, o) => script.model(m, c, o)
      })
      return { modelRuntime: shared, model: shared.getModel(boundModel.provider, boundModel.id)! }
    })

    const connection = await driver.connect({ sessionId, agentId, modelId })
    connections.push(connection)
    const events: AgentRuntimeEvent[] = []
    void (async () => {
      for await (const event of connection.events) events.push(event)
    })()

    const userMessage = messages.saveMessage({
      sessionId,
      message: { id: uuid(), role: 'user', data: { parts: [{ type: 'text', text: 'Delegate a task.' }] } }
    })
    await connection.send({ message: userMessage })
    await expect
      .poll(() => events.some((event) => event.type === 'turn-complete' || event.type === 'error'), { timeout: 10_000 })
      .toBe(true)
    expect(events.filter((event) => event.type === 'error')).toEqual([])

    return { parentSystemPrompt, childSystemPrompt, calls }
  }

  // Catches a task run's result check reaching subagents, whose answers go to the parent.
  it.each([{ fork: true }, { fork: false, inherit: true }, { fork: false }])(
    'checks only the task run root answer for the result (%o)',
    async ({ fork, inherit }) => {
      const { calls } = await runParentAndSubagent({
        fork,
        taskRunResult: true,
        ...(inherit && { configuration: { permission_mode: 'bypassPermissions', subagent_context: 'inherit' } })
      })

      // Spawn, the prose answer, and the one correction for the root; the child answers once.
      expect(calls).toEqual({ parent: 3, child: 1 })
    }
  )

  it('excludes parent instructions, identity, skills, and MCP instructions from non-forked subagents by default', async () => {
    const { parentSystemPrompt, childSystemPrompt } = await runParentAndSubagent({})

    // Parent receives the complete main-agent prompt.
    expect(parentSystemPrompt).toContain(PARENT_INSTRUCTIONS)
    expect(parentSystemPrompt).toContain(SOUL_MARKER)
    expect(parentSystemPrompt).toContain(USER_MARKER)
    expect(parentSystemPrompt).toContain(FACT_MARKER)
    expect(parentSystemPrompt).toContain(PROJECT_CONTEXT_MARKER)
    expect(parentSystemPrompt).toContain(SKILL_MARKER)
    expect(parentSystemPrompt).toContain(MCP_INSTRUCTIONS_MARKER)
    expect(parentSystemPrompt).toContain(`<cwd>\n${workspaceDir.replaceAll('\\', '/')}\n</cwd>`)

    // Non-forked child keeps workspace context + cwd and drops parent-only prompt bloat.
    expect(childSystemPrompt).toContain(`<cwd>\n${workspaceDir.replaceAll('\\', '/')}\n</cwd>`)
    expect(childSystemPrompt).toContain(PROJECT_CONTEXT_MARKER)
    expect(childSystemPrompt).not.toContain(PARENT_INSTRUCTIONS)
    expect(childSystemPrompt).not.toContain('<instructions>')
    expect(childSystemPrompt).not.toContain(SOUL_MARKER)
    expect(childSystemPrompt).not.toContain(USER_MARKER)
    expect(childSystemPrompt).not.toContain(FACT_MARKER)
    expect(childSystemPrompt).not.toContain('<agent_identity>')
    expect(childSystemPrompt).not.toContain(SKILL_MARKER)
    expect(childSystemPrompt).not.toContain('<skills>')
    expect(childSystemPrompt).not.toContain(MCP_INSTRUCTIONS_MARKER)
    expect(childSystemPrompt).not.toContain('<mcp_instructions>')
  })

  it('leaves the legacy intent guide out of DeepSeek parent and isolated subagent prompts', async () => {
    const { parentSystemPrompt, childSystemPrompt } = await runParentAndSubagent({ modelId: DEEPSEEK_MODEL_ID })

    expect(childSystemPrompt).toContain(`<cwd>\n${workspaceDir.replaceAll('\\', '/')}\n</cwd>`)
    expect(parentSystemPrompt).not.toContain('Every tool call takes an `intent` argument')
    expect(childSystemPrompt).not.toContain('Every tool call takes an `intent` argument')
    expect(childSystemPrompt).not.toContain(PARENT_INSTRUCTIONS)
    expect(childSystemPrompt).not.toContain(SOUL_MARKER)
    expect(childSystemPrompt).not.toContain(SKILL_MARKER)
    expect(childSystemPrompt).not.toContain(MCP_INSTRUCTIONS_MARKER)
  })

  it('inherits parent prompt and desktop sections when subagent_context is explicitly set to inherit', async () => {
    const { childSystemPrompt } = await runParentAndSubagent({
      configuration: { permission_mode: 'bypassPermissions', subagent_context: 'inherit' }
    })

    expect(childSystemPrompt).toContain(PARENT_INSTRUCTIONS)
    expect(childSystemPrompt).toContain(SOUL_MARKER)
    expect(childSystemPrompt).toContain(USER_MARKER)
    expect(childSystemPrompt).toContain(FACT_MARKER)
    expect(childSystemPrompt).toContain(PROJECT_CONTEXT_MARKER)
    expect(childSystemPrompt).toContain(SKILL_MARKER)
    expect(childSystemPrompt).toContain(MCP_INSTRUCTIONS_MARKER)
    expect(childSystemPrompt).toContain(`<cwd>\n${workspaceDir.replaceAll('\\', '/')}\n</cwd>`)
  })

  it('preserves parent prompt context on forked subagents to keep the forked prefix intact', async () => {
    const { childSystemPrompt } = await runParentAndSubagent({ fork: true })

    expect(childSystemPrompt).toContain(PARENT_INSTRUCTIONS)
    expect(childSystemPrompt).toContain(SOUL_MARKER)
    expect(childSystemPrompt).toContain(SKILL_MARKER)
    expect(childSystemPrompt).toContain(MCP_INSTRUCTIONS_MARKER)
    expect(childSystemPrompt).toContain(`<cwd>\n${workspaceDir.replaceAll('\\', '/')}\n</cwd>`)
  })

  it('omits workspace project_context for sealed built-in Agent subagents', async () => {
    const { childSystemPrompt } = await runParentAndSubagent({
      agentId: CHERRY_SUPPORT_AGENT_ID,
      configuration: { permission_mode: 'bypassPermissions', builtin_role: 'support' }
    })

    expect(childSystemPrompt).toContain(`<cwd>\n${workspaceDir.replaceAll('\\', '/')}\n</cwd>`)
    expect(childSystemPrompt).not.toContain(PROJECT_CONTEXT_MARKER)
    expect(childSystemPrompt).not.toContain(PARENT_INSTRUCTIONS)
    expect(childSystemPrompt).not.toContain(SOUL_MARKER)
    expect(childSystemPrompt).not.toContain(SKILL_MARKER)
    expect(childSystemPrompt).not.toContain(MCP_INSTRUCTIONS_MARKER)
  })
})
