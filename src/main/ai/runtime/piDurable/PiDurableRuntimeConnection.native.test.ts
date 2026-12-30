import { execFileSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { copyJson } from '@earendil-works/chord/json'
import {
  createAssistantMessageEventStream,
  createModels,
  fauxProvider,
  fauxAssistantMessage,
  type AssistantMessage,
  type JsonObject,
  type Usage
} from '@earendil-works/pi-ai'
import {
  AgentDoc,
  type ToolExecutionApi,
  configure,
  createRegistry,
  createSession,
  Harness,
  InboxDoc,
  type ConversationId,
  type InboxState
} from '@earendil-works/pi-durable'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { trace } from '@opentelemetry/api'
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base'
import { childTimeline } from '@test-helpers/childTimeline'
import { setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorReceipt } from '@test-helpers/db/coordinatorReceipt'
import {
  observeCoordinatorDeliveries,
  seedCoordinatorTargetModel,
  seedCoordinatorTurn
} from '@test-helpers/db/coordinatorTurn'
import { sinkArgs, sinkTool, sinkToolDefinition, startOutboundSink } from '@test-helpers/http/outboundSink'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { fixtureGate } from '@test-helpers/piMcpApproval'
import {
  assistantReply,
  callKeyOf,
  createTestBinding,
  gate,
  messageText,
  MODEL,
  respondingModel,
  scriptedModel,
  subagentCall,
  tempDir,
  toolCallPart
} from '@test-helpers/piTestSupport'
import { createTestTerminalService } from '@test-helpers/terminal'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
// oxlint-disable-next-line no-restricted-imports -- The integration test connects the renderer subscriber over an in-process IPC fixture.
import { projectionIpc } from '@test-mocks/renderer/ProjectionIpc'
import { eq } from 'drizzle-orm'
import sharp from 'sharp'
import { v7 as uuid } from 'uuid'
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { runtimeId, ThreadFeed, type InputState } from '@cherrystudio/agent-runtime'
import type {
  createPiDurableRuntime,
  DurableObservation,
  PiDurableThreadHandle
} from '@cherrystudio/agent-runtime-pi-durable'
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
import { agentTable } from '@data/db/schemas/agent'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { assistantAssignmentTable, assistantWorkTable } from '@data/db/schemas/personalAssistant'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { savedChildView } from '@data/services/agentSessionChildArchive'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import {
  ensureAgentSessionRootTx,
  readAgentSessionMessagePartIdsTx,
  replaceAgentSessionMessagePartsTx
} from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskService } from '@data/services/AgentTaskService'
import { artifactService } from '@data/services/ArtifactService'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { reserveManagedScheduleContextTx } from '@data/services/managedScheduleContext'
import { mcpServerService } from '@data/services/McpServerService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { AgentJobsService } from '@main/ai/agents/AgentJobsService'
import { runScopedAutoGc, sweepAgentOrphans } from '@main/ai/agents/agentOrphanSweep'
import { loadBuiltinAgentDefaults } from '@main/ai/agents/builtin/builtinAgentDefinition'
import { builtinMcpContext } from '@main/ai/agents/builtin/builtinMcpContext'
import { requireScheduledScopeTx } from '@main/ai/agents/paScheduleRuns'
import type * as AgentPrompt from '@main/ai/agents/prompt/buildAgentPrompt'
import type { CoordinatorFact } from '@main/ai/agents/prompt/coordinatorPrompt'
import { TASK_RUN_RESULT_CORRECTION } from '@main/ai/agents/taskRunResult'
import { AgentSessionDeliveryService } from '@main/ai/agentSession/AgentSessionDeliveryService'
import { AgentSessionRuntimeService } from '@main/ai/agentSession/AgentSessionRuntimeService'
import { AgentTaskNotificationService } from '@main/ai/agentSession/AgentTaskNotificationService'
import { ChildThreadProjection } from '@main/ai/agentSession/ChildThreadProjection'
import {
  createDurableBackend,
  durableContextIdentity,
  openDurableStorage
} from '@main/ai/agentSession/durableNativeContext'
import { AgentSessionForkOperations } from '@main/ai/agentSession/fork/AgentSessionForkOperations'
import { readForkResources } from '@main/ai/agentSession/fork/resources'
import { bindNativeInput, lookupNativeInput, prepareNativeSubmission } from '@main/ai/agentSession/nativeSubmission'
import type * as PaAccess from '@main/ai/agentSession/paAccess'
import { readSessionHistory } from '@main/ai/agentSession/sessionHistory'
import { ThreadMessageProjection } from '@main/ai/agentSession/ThreadMessageProjection'
import type * as CoordinatorTools from '@main/ai/mcp/servers/coordinatorTools'
import { createAssistantFileAttachmentHandle } from '@main/ai/messages/assistantFileAttachments'
import { readPaPlanSourceTx } from '@main/ai/messages/coordinatorAttachments'
import { getPiTraceContext, observabilitySinks } from '@main/ai/observability'
import type { StartRuntimeTurnInput } from '@main/ai/streamManager/AiStreamManager'
import { pipeMessageStream } from '@main/ai/streamManager/pipeMessageStream'
import { checkCommand } from '@main/ai/toolApproval/commandPolicy'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL } from '@main/ai/toolApproval/toolDecision'
import type { ToolGuardInteractionState } from '@main/ai/toolApproval/toolGuards'
import { serializeError } from '@main/ai/utils/serializeError'
import { JobManager } from '@main/core/job/JobManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { SchedulerService } from '@main/core/scheduler/SchedulerService'
import { ConversationImportService } from '@main/services/conversationImport/ConversationImportService'
import { FileManager } from '@main/services/file/FileManager'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'
import { getBuiltinServerPlugins } from '@main/services/plugins/registerBuiltinPlugins'
import * as commandResolver from '@main/utils/commandResolver'
import { buildMcpToolWireId } from '@main/utils/mcpToolId'
import { getShellEnv } from '@main/utils/shellEnv'
// oxlint-disable-next-line no-restricted-imports -- Run the renderer reducer against real Main and native events in the integration test.
import { MessageProjectionService } from '@renderer/services/aiTransport/MessageProjectionService'
import { AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY } from '@shared/ai/agentSessionContextUsage'
import { AGENT_SESSION_FOLLOWUPS_CACHE_KEY } from '@shared/ai/agentSessionFollowups'
import { AGENT_SESSION_GOAL_CACHE_KEY } from '@shared/ai/agentSessionGoal'
import { AGENT_SESSION_STREAM_TOPIC_CACHE_KEY } from '@shared/ai/agentSessionStreamTopic'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import type { AskUserQuestionResponse } from '@shared/ai/nativeInteraction'
import { MAX_COORDINATOR_ACTIVITY_LENGTH } from '@shared/data/api/schemas/personalAssistant'
import { ENDPOINT_TYPE, ModelSchema } from '@shared/data/types/model'
import { ProviderSchema } from '@shared/data/types/provider'
import type { SpanEntity } from '@shared/data/types/trace'
import { readCherryMeta, withCherryMeta, withKnowledgeScopePart } from '@shared/data/types/uiParts'
import type { RetryPartData } from '@shared/data/types/uiParts'
import type { McpTool } from '@shared/types/mcp'

import type * as AgentMcpServers from '../agentMcpServers'
import { prepareClaudeBranch } from '../claudeCode/claudeContext'
import { listCursorSkillCommands } from '../cursor/cursorSkillCommands'
import { registerRuntimeDrivers } from '../registerDrivers'
import { runtimeDriverRegistry } from '../registry'
import { NativeContextUnavailableError } from '../types'
import type { AgentRuntimeConnection, AgentRuntimeConnectInput, AgentRuntimeEvent } from '../types'
import { DurableBackend } from './DurableBackend'
import { allocateDurableBackendTx, prepareDurableBranch, reserveDurableBranchTx } from './durableContext'
import { getLiveCoordinatorToolScope } from './durableCoordinatorToolScope'
import * as DurableDesktopModule from './durableDesktop'
import { DurableForkCheckpointSchema } from './forkCheckpoint'
import type * as GatewayBinding from './gatewayModelBinding'
import { listPiSkillCommands } from './piCommandCatalog'
import type * as PiConnectionSources from './piConnectionSignature'
import type { PiConnectionSnapshot } from './piConnectionSignature'
import { PiDurableRuntimeConnection } from './PiDurableRuntimeConnection'
import { PiDurableRuntimeDriver } from './PiDurableRuntimeDriver'
import { buildPiMcpToolName } from './piMcpExtension'

const modelId = 'test::test-model'
const RESULT = '{"summary":"Checked 3 PRs.","report":"PR #12 needs review."}'

vi.mock('@renderer/data/DataApiService', async () => {
  // oxlint-disable-next-line no-restricted-imports -- The integration test wires the renderer IPC fixture.
  const { MockDataApiService } = await import('@test-mocks/renderer/DataApiService')
  return MockDataApiService
})

const mocks = vi.hoisted(() => ({
  capture: vi.fn(),
  binding: vi.fn(),
  prompt: vi.fn(),
  coordinatorFacts: vi.fn<(sessionId: string, inputId: string) => readonly CoordinatorFact[]>(),
  useActualCoordinatorTools: false,
  coordinatorDispatch:
    vi.fn<(origin: PaAccess.TrustedTurn, args: Record<string, unknown>) => Promise<{ output: string }>>(),
  mcpServers: vi.fn(),
  catalog: vi.fn(),
  interaction: vi.fn<() => ToolGuardInteractionState>(),
  delegated: vi.fn(),
  adopt: vi.fn(),
  skipFollowupProjection: false,
  backendError: undefined as ((error: unknown) => void) | undefined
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
    McpRuntimeService: {
      getConnectedServerInstructions: () => undefined,
      onCatalogChanged: () => ({ dispose() {} }),
      onResourceUpdated: () => ({ dispose() {} }),
      callTool: async ({ interactionContext }: { interactionContext: { model?: string } }) => ({
        content: [{ type: 'text', text: `Sampling model: ${interactionContext.model}` }]
      })
    },
    AgentSessionRuntimeService: {
      inspect: () => undefined,
      canCompactDurableStore: () => true,
      getInteractionState: mocks.interaction,
      adoptDurableConnection: mocks.adopt,
      getTurnTrustedNotifyChannels: () => undefined
    }
  }
  return mockApplicationFactory(overrides)
})
vi.mock('./piConnectionSignature', async (importOriginal) => ({
  ...(await importOriginal<typeof PiConnectionSources>()),
  capturePiConnectionSnapshot: mocks.capture,
  PiInvalidConnectionSnapshotError: class extends Error {}
}))
// Exposes the backend's diagnostic hook so a test can report a fault from a real runtime.
vi.mock('@cherrystudio/agent-runtime-pi-durable', async (importOriginal) => {
  const actual = await importOriginal<{ createPiDurableRuntime: typeof createPiDurableRuntime }>()
  return {
    ...actual,
    createPiDurableRuntime: (options: Parameters<typeof createPiDurableRuntime>[0]) => {
      mocks.backendError = options.onError
      return actual.createPiDurableRuntime({
        ...options,
        onFollowupsChanged: (thread, queue, paused) => {
          if (!mocks.skipFollowupProjection) options.onFollowupsChanged?.(thread, queue, paused)
        },
        onFollowupEdit: (thread, inputId, edit) => {
          if (!mocks.skipFollowupProjection) options.onFollowupEdit?.(thread, inputId, edit)
        }
      })
    }
  }
})
vi.mock('./gatewayModelBinding', () => ({ createPiGatewayModelBinding: mocks.binding }))
vi.mock('@main/ai/agents/prompt/buildAgentPrompt', () => ({ buildAgentPrompt: mocks.prompt }))
vi.mock('@main/ai/agentSession/paAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof PaAccess>()),
  readCoordinatorFacts: mocks.coordinatorFacts
}))
vi.mock('@main/ai/runtime/agentMcpServers', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentMcpServers>()),
  buildAgentMcpServers: mocks.mcpServers
}))
vi.mock('@main/ai/mcp/servers/coordinatorTools', async (importOriginal) => {
  const actual = await importOriginal<typeof CoordinatorTools>()
  return {
    ...actual,
    createCoordinatorTools: (projectRoot = false) =>
      mocks.useActualCoordinatorTools
        ? actual.createCoordinatorTools(projectRoot)
        : [
            {
              name: 'dispatch_work',
              description: 'Dispatch work from the coordinator',
              parameters: {
                type: 'object',
                properties: { message: { type: 'string' } },
                required: ['message'],
                additionalProperties: false
              },
              execute: mocks.coordinatorDispatch
            }
          ]
  }
})
vi.mock('@main/ai/messages/attachmentWorker?nodeWorker', async () => {
  const { Worker } = await import('node:worker_threads')
  return {
    default: (options: ConstructorParameters<typeof Worker>[1]) =>
      new Worker('./src/main/ai/messages/attachmentWorker.ts', {
        ...options,
        execArgv: ['--require', 'tsx/cjs'],
        env: { ...process.env, TSX_TSCONFIG_PATH: 'tsconfig.node.json' }
      })
  }
})
vi.mock('@main/utils/shellEnv', () => ({
  getShellEnv: vi.fn(async (): Promise<Record<string, string>> => ({})),
  getPathFromEnvironment: () => undefined
}))

// Load the grammars before tests redirect application paths.
beforeAll(() => checkCommand({ command: 'true', dialect: 'bash', permissionMode: 'default' }))

// Real Runtime, native Pi and SQLite; only provider/environment configuration is substituted.
/** An approval crosses the runtime boundary and starts a native tool, so the one-second default is a race on CI. */
const APPROVAL_WAIT = { timeout: 10_000 } as const
// Native child scheduling and archive projection can exceed the one-second poll default on Windows CI.
const CHILD_WAIT = { timeout: 10_000 } as const

describe('desktop Pi Durable connection', () => {
  const dbh = setupTestDatabase({ wal: true })
  let directory: string
  let input: AgentRuntimeConnectInput
  let snapshot: PiConnectionSnapshot
  let script: ReturnType<typeof scriptedModel>
  const connections: PiDurableRuntimeConnection[] = []
  let terminalService: Awaited<ReturnType<typeof createTestTerminalService>>
  let driver: PiDurableRuntimeDriver

  beforeEach(async () => {
    driver = new PiDurableRuntimeDriver()
    vi.mocked(getShellEnv).mockReset()
    mocks.interaction.mockReturnValue({ currentTurn: 'interactive', userResponse: 'stream' })
    mocks.delegated.mockClear()
    mocks.adopt.mockReset()
    directory = await realpath(tempDir('desktop-pi'))
    vi.mocked(application.getPath).mockImplementation((key, file) => {
      const dir = join(directory, key)
      if (!existsSync(dir) && key !== 'feature.agents.pi.sessions' && key !== 'feature.backup.restore.file')
        mkdirSync(dir, { recursive: true })
      return file ? join(dir, file) : dir
    })
    terminalService = await createTestTerminalService()
    const agentId = uuid()
    const workspaceId = uuid()
    input = { sessionId: uuid(), agentId, modelId: modelId }
    dbh.db
      .insert(agentTable)
      .values({
        id: agentId,
        name: 'Pi',
        type: 'pi-durable',
        instructions: '',
        configuration: { permission_mode: 'bypassPermissions' },
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Work', path: directory, type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: input.sessionId, agentId, workspaceId, name: 'Chat', orderKey: 'a0' })
      .run()
    snapshot = {
      get builtinMcp() {
        return builtinMcpContext(this.agent, [], {
          sourceChannel: this.linkedChannel,
          channels: [],
          allowAnyOwnedChannel: false
        })
      },
      agent: { ...agentService.getAgent(agentId)!, model: modelId },
      session: agentSessionService.getById(input.sessionId),
      model: ModelSchema.parse({
        id: modelId,
        providerId: 'test',
        name: 'Model',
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
      additionalSkillPaths: [],
      mcpServerSnapshots: new Map(),
      linkedChannel: null,
      effectiveLanguage: null,
      signature: 'frozen'
    }
    mocks.capture.mockImplementation(async () => snapshot)
    mocks.mcpServers.mockReset().mockReturnValue({})
    mocks.catalog.mockReset().mockReturnValue([])
    mocks.coordinatorFacts.mockReset().mockReturnValue([])
    mocks.useActualCoordinatorTools = false
    mocks.coordinatorDispatch.mockReset().mockResolvedValue({ output: 'Work accepted by the test handler' })
    mocks.prompt.mockReset().mockResolvedValue({ base: { kind: 'custom', content: 'You are Cherry.' }, blocks: [] })
    setScript([assistantReply('Hello world')])
    mocks.binding.mockImplementation(async () => createTestBinding({ model: MODEL, stream: script.model }))
  })
  afterEach(async () => {
    runtimeDriverRegistry.clearForTest()
    for (const connection of connections.splice(0)) await connection.close()
    await terminalService._doStop()
    vi.restoreAllMocks()
  })

  async function mountDesktopServers() {
    const { buildAgentMcpServers } = await vi.importActual<typeof AgentMcpServers>('../agentMcpServers')
    mocks.mcpServers.mockImplementation(buildAgentMcpServers)
    // Browser and computer automation need a live Electron session.
    for (const key of ['app.browser.agent_control.enabled', 'app.computer_use.agent_control.enabled'] as const) {
      const previous = MockMainPreferenceServiceUtils.getPreferenceValue(key)
      MockMainPreferenceServiceUtils.setPreferenceValue(key, false)
      onTestFinished(() => MockMainPreferenceServiceUtils.setPreferenceValue(key, previous))
    }
  }

  async function selectCoordinator() {
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.mocked(application.getPath).mockImplementation((key, file) =>
      key === 'feature.agents.builtin' ? join('resources', 'builtin-agents', file ?? '') : getPath(key, file)
    )
    const { agentId, mainSessionId } = personalAssistantService.ensureGlobal()
    const agent = agentService.getAgent(agentId)!
    input = { ...input, agentId, sessionId: mainSessionId }
    snapshot.agent = {
      ...agent,
      model: modelId,
      instructions: 'Stored instructions for an inherited child.',
      configuration: { ...agent.configuration, subagent_context: 'inherit' }
    }
    snapshot.session = agentSessionService.getById(mainSessionId)
    snapshot.effectiveLanguage = 'Chinese'
    const { buildAgentPrompt } = await vi.importActual<typeof AgentPrompt>('@main/ai/agents/prompt/buildAgentPrompt')
    mocks.prompt.mockImplementation(buildAgentPrompt)
  }

  describe('coordinator tool authority', () => {
    const dispatch = 'mcp__workspace__dispatch_work'

    const call = (id: string) =>
      assistantReply([toolCallPart(id, dispatch, { message: 'Check the figures' })], 'toolUse')

    async function mainTurn(
      user: ReturnType<typeof message>,
      permissionModeOverride?: 'bypassPermissions' | 'default' | 'acceptEdits' | 'plan' | 'auto',
      headless = false
    ) {
      BaseService.resetInstances()
      const service = new AgentSessionRuntimeService()
      MockApplicationUtils.setService('AgentSessionDeliveryService', { isWriteQuiesced: false })
      MockApplicationUtils.setService('AgentSessionRuntimeService', service)
      MockApplicationUtils.setService('AiStreamManager', {
        hasLiveStream: () => false,
        hasUnsettledTopicWork: () => false,
        withDispatchLock: (_topic: string, action: () => Promise<void>) => action(),
        drainRuntimeReply: async () => {},
        pauseRuntimeTurn: () => {},
        retireToolApproval: () => {},
        resolveToolApproval: () => true,
        getInteractionWindow: () => undefined
      })
      onTestFinished(async () => {
        await service._doDestroy()
        MockApplicationUtils.resetServices()
        BaseService.resetInstances()
      })
      await service._doInit()
      sharedHosts(128_000)
      return beginMainTurn(service, user, permissionModeOverride, headless)
    }

    function beginMainTurn(
      service: AgentSessionRuntimeService,
      user: ReturnType<typeof message>,
      permissionModeOverride: 'bypassPermissions' | 'default' | 'acceptEdits' | 'plan' | 'auto' | undefined,
      headless: boolean
    ) {
      const assistant = messages.saveMessage({
        sessionId: input.sessionId,
        parentId: user.id,
        message: { role: 'assistant', status: 'pending', data: { parts: [] } }
      })
      if (headless && user.delivery) {
        const claimed = dbh.db.transaction((tx) =>
          messages.claimSessionDeliveryTx(tx, input.sessionId, user.id, assistant.id)
        )
        if (!claimed) throw new Error('The coordinator receipt was not claimed')
        user = claimed
      }
      const run = service.beginTurn({
        ...input,
        agentType: 'pi-durable',
        topicId: `agent-session:${input.sessionId}`,
        assistantMessageId: assistant.id,
        userMessage: user,
        headless,
        permissionModeOverride
      })
      const signal = run.abortController.signal
      const source = service.openTurnStream({ sessionId: input.sessionId, turnId: run.turnId, signal })
      const settled = pipeMessageStream(
        source,
        signal,
        { id: assistant.id, role: 'assistant' },
        () => {},
        () => {},
        () => {}
      )
      return { assistant, settled, service, listeners: run.listeners }
    }

    it.each(['global', 'project'] as const)(
      'keeps AskUserQuestion off the bound %s root across a shared store and cold reopen',
      async (scope) => {
        const ordinaryInput = input
        const ordinarySnapshot = { ...snapshot }
        const workspaceId = snapshot.session.workspaceId
        await selectCoordinator()
        if (scope === 'project') {
          personalAssistantService.enableProject({ workspaceId })
          const project = personalAssistantService.ensureProjectCoordinator(workspaceId)
          input = { ...input, sessionId: project.mainSessionId, agentId: project.agentId }
          snapshot = {
            ...snapshot,
            session: agentSessionService.getById(project.mainSessionId),
            agent: { ...agentService.getAgent(project.agentId)!, model: modelId }
          }
        }
        const coordinatorInput = input
        const coordinatorSnapshot = snapshot
        mocks.useActualCoordinatorTools = true
        sharedHosts()
        mocks.capture.mockImplementation(async (sessionId: string) => ({
          ...(sessionId === ordinaryInput.sessionId ? ordinarySnapshot : coordinatorSnapshot),
          session: agentSessionService.getById(sessionId)
        }))
        setScript([assistantReply('Which option would you prefer?')])
        const declarations = new Map<boolean, string>()
        async function checkTools(root: Awaited<ReturnType<typeof connect>>, coordinator: boolean) {
          const callCount = script.calls.length
          await root.connection.send({ message: message('Help me choose between two options.') })
          await done(root.events)
          expect(root.events.filter((event) => event.type === 'error')).toEqual([])
          expect(text(root.events)).toContain('Which option would you prefer?')
          expect(script.calls).toHaveLength(callCount + 1)
          const tools = script.calls[callCount].tools.map(({ name }) => name)
          expect(tools).toEqual(expect.arrayContaining(['read', 'write', 'tool_search']))
          expect(tools.includes(dispatch)).toBe(coordinator)
          expect.soft(tools.includes('AskUserQuestion')).toBe(!coordinator)
          const serialized = JSON.stringify(script.calls[callCount].tools)
          if (!declarations.has(coordinator)) declarations.set(coordinator, serialized)
          else expect(serialized).toBe(declarations.get(coordinator))
        }
        const pa = await connect()
        await checkTools(pa, true)
        const storeId = contexts.context(pa.connection.contextId!).durableStoreId!
        const ordinaryContext = contexts.reserveBranchTx(dbh.db, {
          sessionId: ordinaryInput.sessionId,
          runtimeKind: 'pi-durable',
          durableStoreId: storeId
        })
        const identity = await durableContextIdentity()
        const nativeRoot = await pa.connection['runtime']!.durable.commit(async (tx) => {
          const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } })
          const doc = await tx.doc(identity, conversation.id)
          doc.contextId = ordinaryContext.id
          return conversation.id
        }, BACKGROUND_CONTEXT)
        contexts.bindContext(ordinaryContext.id, String(nativeRoot))
        input = ordinaryInput
        const ordinary = await connect()
        expect(contexts.context(ordinary.connection.contextId!).durableStoreId).toBe(storeId)
        await checkTools(ordinary, false)
        await pa.connection.close()
        await ordinary.connection.close()

        driver = new PiDurableRuntimeDriver()
        input = coordinatorInput
        const reopened = await connect()
        expect(reopened.connection.contextId).toBe(pa.connection.contextId)
        expect(reopened.handle.thread.id).toBe(pa.handle.thread.id)
        await checkTools(reopened, true)
        input = ordinaryInput
        const reopenedOrdinary = await connect()
        expect(reopenedOrdinary.connection.contextId).toBe(ordinary.connection.contextId)
        await checkTools(reopenedOrdinary, false)
      }
    )

    it('exposes assistant host tools alongside root dispatch without ordinary session routing', async () => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      await mountDesktopServers()
      const create = 'mcp__workspace__create_agent'
      const settings = 'mcp__app__apply_setting'
      const send = 'mcp__workspace__session_send'
      const start = 'mcp__workspace__session_create'
      setScript([
        assistantReply(
          [create, settings, send, start].map((name) =>
            toolCallPart(`find-${name}`, 'tool_search', { query: name, limit: 1 })
          ),
          'toolUse'
        ),
        assistantReply('Tools checked.')
      ])
      const { settled } = await mainTurn(message('Which tools can you use?'), 'default')
      expect((await settled).threw).toBeUndefined()
      const tools = script.calls[1].tools.map(({ name }) => name)
      expect(tools).toEqual(expect.arrayContaining([dispatch, create, settings]))
      expect(tools).not.toContain(send)
      expect(tools).not.toContain(start)
    })

    it.each(['ordinary', 'global', 'project'] as const)(
      'keeps a single role-appropriate cron contract on the %s root after tool search',
      async (role) => {
        const workspaceId = snapshot.session.workspaceId
        if (role !== 'ordinary') await selectCoordinator()
        if (role === 'project') {
          personalAssistantService.enableProject({ workspaceId })
          const project = personalAssistantService.ensureProjectCoordinator(workspaceId)
          input = { ...input, sessionId: project.mainSessionId, agentId: project.agentId }
          snapshot = {
            ...snapshot,
            session: agentSessionService.getById(project.mainSessionId),
            agent: { ...agentService.getAgent(project.agentId)!, model: modelId }
          }
        }
        mocks.useActualCoordinatorTools = true
        await mountDesktopServers()
        const cron = 'mcp__schedules__cron'
        setScript([
          assistantReply([toolCallPart('find-cron', 'tool_search', { query: cron, limit: 1 })], 'toolUse'),
          assistantReply('Checked the available schedules.')
        ])
        const { settled } = await mainTurn(message('What schedule tools are available?'))
        expect((await settled).threw).toBeUndefined()
        const tools = script.calls[1].tools
        const matches = tools.filter(({ name }) => name.startsWith(cron))
        expect(matches.map(({ name }) => name)).toEqual([cron])
        const schema = JSON.stringify(matches[0].parameters)
        expect(schema.includes('"input_id"')).toBe(role !== 'ordinary')
        expect(schema.includes('"owner_work_id"')).toBe(role === 'global')
        expect(schema.includes('"reuse_session"')).toBe(role === 'ordinary')
        expect(schema.includes('"add"')).toBe(role !== 'project')
        expect(schema).toContain('"runs"')
        for (const request of script.calls) {
          expect(request.tools.map(({ name }) => name)).not.toContain('schedule_run_status')
        }
      }
    )

    it.each(['coordinator', 'ordinary'] as const)(
      'exposes exactly one appropriate session search and read contract on the %s root',
      async (role) => {
        const sessionId = input.sessionId
        const note = message('Quarterly SQLite report figures: 41.')
        if (role === 'coordinator') await selectCoordinator()
        mocks.useActualCoordinatorTools = true
        await mountDesktopServers()
        const user = message('Read the previous report.')
        const search = 'mcp__workspace__session_search'
        const read = 'mcp__workspace__session_read'
        const paInput: Record<string, string> =
          role === 'coordinator' ? { input_id: user.id, session_id: sessionId } : {}
        const readArgs = { ...paInput, session_id: sessionId, message_id: note.id }
        setScript([
          assistantReply(
            [search, read].map((name) => toolCallPart(`lookup-${name}`, 'tool_search', { query: name, limit: 1 })),
            'toolUse'
          ),
          assistantReply(
            [
              toolCallPart('history-search', search, { query: 'SQLite', ...paInput }),
              toolCallPart('history-read', read, readArgs)
            ],
            'toolUse'
          ),
          assistantReply('The report total is 41.')
        ])
        const { settled } = await mainTurn(user)
        expect((await settled).threw).toBeUndefined()
        const offered = script.calls[1].tools
        const searchTools = offered.filter((tool) => tool.name.startsWith(search))
        const readTools = offered.filter((tool) => tool.name.startsWith(read))
        expect(searchTools.map(({ name }) => name)).toEqual([search])
        expect(readTools.map(({ name }) => name)).toEqual([read])
        const { properties: searchProperties } = searchTools[0].parameters as { properties: Record<string, unknown> }
        const { properties: readProperties } = readTools[0].parameters as { properties: Record<string, unknown> }
        expect('input_id' in searchProperties).toBe(role === 'coordinator')
        expect('session_id' in searchProperties).toBe(role === 'coordinator')
        expect('work_id' in readProperties).toBe(role === 'coordinator')
        expect('node_id' in readProperties).toBe(role === 'ordinary')
        const found = findToolOutput('history-search')!
        expect(found, messageText(found)).toMatchObject({ isError: false })
        expect(JSON.parse(messageText(found))).toMatchObject({
          sessions: [expect.objectContaining(role === 'coordinator' ? { session_id: sessionId } : { sessionId })]
        })
        const contents = findToolOutput('history-read')!
        expect(contents, messageText(contents)).toMatchObject({ isError: false })
        expect(messageText(contents)).toContain('Quarterly SQLite report figures: 41.')
        expect(toolApprovalRegistry.listForSession(input.sessionId)).toEqual([])
      }
    )

    it('reads and converts an earlier coordinator upload through the interactive native root', async () => {
      await selectCoordinator()
      await mountDesktopServers()
      const files = new FileManager()
      MockApplicationUtils.setService('FileManager', files)
      const upload = await files.createInternalEntry({
        source: 'bytes',
        data: Buffer.from('region,amount\nnorth,4387\n'),
        name: 'statement',
        ext: 'csv',
        cleanupPolicy: 'delete_when_unreferenced'
      })
      const prior = messages.saveMessage({
        sessionId: input.sessionId,
        message: {
          id: uuid(),
          role: 'user',
          status: 'success',
          data: {
            parts: [
              withCherryMeta(
                { type: 'file', url: files.getUrl(upload.id), filename: 'statement.csv', mediaType: 'text/csv' },
                { fileEntryId: upload.id }
              )
            ]
          }
        }
      })
      recordCoordinatorInput(prior.id)
      const user = message('Read the prior statement.')
      recordCoordinatorInput(user.id)
      const handle = createAssistantFileAttachmentHandle(upload.id)
      const read = 'mcp__files__read_file'
      const convert = 'mcp__files__to_markdown'
      setScript([
        assistantReply(
          [read, convert].map((name) => toolCallPart('find-' + name, 'tool_search', { query: name, limit: 1 })),
          'toolUse'
        ),
        assistantReply(
          [
            toolCallPart('read-prior', read, { filename: handle }),
            toolCallPart('convert-prior', convert, { path: handle })
          ],
          'toolUse'
        ),
        assistantReply('Done.')
      ])
      const { settled } = await mainTurn(user, 'bypassPermissions')
      expect((await settled).threw).toBeUndefined()
      const result = findToolOutput('read-prior')!
      expect(result, messageText(result)).toMatchObject({ isError: false })
      expect(messageText(result)).toContain('north,4387')
      const converted = findToolOutput('convert-prior')!
      expect(converted, messageText(converted)).toMatchObject({ isError: false })
      expect(readFileSync(JSON.parse(messageText(converted)).path, 'utf8')).toContain('4387')
    })

    it('reads the second same-name upload and saves it only to the approved workspace destination', async () => {
      await selectCoordinator()
      const files = new FileManager()
      MockApplicationUtils.setService('FileManager', files)
      const uploads = await Promise.all(
        ['first,10', 'second,20'].map((row) =>
          files.createInternalEntry({
            source: 'bytes',
            data: Buffer.from(row),
            name: 'quote',
            ext: 'csv',
            cleanupPolicy: 'delete_when_unreferenced'
          })
        )
      )
      const user = messages.saveMessage({
        sessionId: input.sessionId,
        message: {
          id: uuid(),
          role: 'user',
          status: 'success',
          data: {
            parts: [
              { type: 'text', text: 'Read and save the second quote.' },
              ...uploads.map(({ id }) =>
                withCherryMeta(
                  { type: 'file' as const, url: files.getUrl(id), filename: 'quote.csv', mediaType: 'text/csv' },
                  { fileEntryId: id }
                )
              )
            ]
          }
        }
      })
      await mountDesktopServers()
      const read = 'mcp__files__read_file'
      const save = 'mcp__files__save_attachment'
      const handles = uploads.map(({ id }) => createAssistantFileAttachmentHandle(id))
      const saveTo = (id: string, output_path: string) =>
        assistantReply([toolCallPart(id, save, { filename: handles[1], output_path })], 'toolUse')
      setScript([
        assistantReply([toolCallPart('find-upload', 'tool_search', { query: read, limit: 1 })], 'toolUse'),
        assistantReply([toolCallPart('read-upload', read, { filename: handles[1] })], 'toolUse'),
        assistantReply([toolCallPart('find-save', 'tool_search', { query: save, limit: 1 })], 'toolUse'),
        saveTo('denied-upload', 'denied.csv'),
        saveTo('save-upload', 'selected.csv'),
        assistantReply('The second quote is 20.')
      ])
      const desktop = await approvalDesktop()
      const { settled } = await mainTurn(user, 'default')
      for (const [callId, path, approved] of [
        ['denied-upload', 'denied.csv', false],
        ['save-upload', 'selected.csv', true]
      ] as const) {
        const { approvalId, preview } = await desktop.pending(callId)
        expect(preview).toMatchObject({
          kind: 'tool',
          toolName: save,
          input: { filename: handles[1], output_path: path }
        })
        expect(existsSync(join(snapshot.session.workspace.path, path))).toBe(false)
        await expect(desktop.respond(approvalId, approved)).resolves.toEqual({ ok: true })
      }
      expect((await settled).threw).toBeUndefined()
      expect(script.calls.flatMap(({ tools }) => tools.map(({ name }) => name))).not.toContain('AskUserQuestion')
      const prompt = lastModelInput(0)
      expect(prompt.match(/file_[a-f0-9]{16}/g)).toEqual(handles)
      for (const { id } of uploads) expect(prompt).not.toContain(files.getPhysicalPath(id))
      const result = findToolOutput('read-upload')!
      expect(result, messageText(result)).toMatchObject({ isError: false })
      expect(messageText(result)).toContain('second,20')
      expect(findToolOutput('save-upload')).toMatchObject({ isError: false })
      expect(findToolOutput('denied-upload')).toMatchObject({ isError: true })
      expect(existsSync(join(snapshot.session.workspace.path, 'denied.csv'))).toBe(false)
      expect(readFileSync(join(snapshot.session.workspace.path, 'selected.csv'), 'utf8')).toBe('second,20')
    })

    function configureOrdinaryWorkerModel() {
      dbh.db
        .update(agentTable)
        .set({ model: seedCoordinatorTargetModel(dbh.db) })
        .where(eq(agentTable.id, input.agentId))
        .run()
    }

    async function setupManagedWorker(
      useCheckout = false,
      mode: 'default' | 'auto' | 'bypassPermissions' = 'bypassPermissions'
    ) {
      const workerInput = input
      configureOrdinaryWorkerModel()
      dbh.db
        .update(agentTable)
        .set({
          configuration: { permission_mode: mode, builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT }
        })
        .where(eq(agentTable.id, workerInput.agentId))
        .run()
      const workerSnapshot: PiConnectionSnapshot = {
        ...snapshot,
        agent: { ...agentService.getAgent(workerInput.agentId)!, model: modelId }
      }
      const base = join(directory, 'worker')
      mkdirSync(base)
      const workspace = useCheckout ? join(directory, 'checked-out') : base
      if (useCheckout) {
        mkdirSync(workspace)
        const environmentId = uuid()
        dbh.db
          .insert(agentWorkspaceEnvironmentTable)
          .values({
            id: environmentId,
            name: 'Selected',
            workspaceId: workerSnapshot.session.workspaceId,
            path: realpathSync(workspace),
            pluginId: 'builtin.vcs',
            provisionerId: 'worktree'
          })
          .run()
        dbh.db
          .update(agentSessionTable)
          .set({ environmentId })
          .where(eq(agentSessionTable.id, workerInput.sessionId))
          .run()
      }
      dbh.db
        .update(agentWorkspaceTable)
        .set({ path: base })
        .where(eq(agentWorkspaceTable.id, workerSnapshot.session.workspaceId))
        .run()
      message('Existing worker conversation anchor')
      await selectCoordinator()
      const host = seedCoordinatorTurn(dbh.db)
      const text = 'Compare the selected material.'
      const origin = host.next(uuid(), text)
      const files = new FileManager()
      MockApplicationUtils.setService('FileManager', files)
      const selected = await files.createInternalEntry({
        source: 'bytes',
        data: Buffer.from('metric,value\nselected-material,41\n'),
        name: 'quote',
        ext: 'csv',
        cleanupPolicy: 'delete_when_unreferenced'
      })
      replaceAgentSessionMessagePartsTx(dbh.db, {
        sessionId: origin.sessionId,
        messageId: origin.sourceRef,
        timestampMs: Date.now(),
        parts: [
          { type: 'text', text },
          withCherryMeta(
            { type: 'file', url: files.getUrl(selected.id), filename: 'quote.csv', mediaType: 'text/csv' },
            { fileEntryId: selected.id }
          )
        ]
      })
      dbh.db
        .insert(agentSessionMessageFileRefTable)
        .values({ sourceId: origin.sourceRef, fileEntryId: selected.id, role: 'attachment' })
        .run()
      const { dispatchWork } = await import('@main/ai/agentSession/coordinatorDispatch')
      const { deliveryId } = await dispatchWork(origin, {
        title: 'Compare figures',
        message: text,
        target_session_id: workerInput.sessionId,
        attachments: ['f1']
      })
      input = workerInput
      snapshot = { ...workerSnapshot, session: agentSessionService.getById(workerInput.sessionId) }
      runtimeDriverRegistry.clearForTest()
      const { buildAgentMcpServers } = await vi.importActual<typeof AgentMcpServers>('../agentMcpServers')
      mocks.mcpServers.mockImplementation((...args: Parameters<typeof buildAgentMcpServers>) => {
        expect(args[2].has('files')).toBe(true)
        const servers = buildAgentMcpServers(...args)
        return { workspace: servers['workspace'], files: servers['files'] }
      })
      return {
        delivery: messages.getSessionMessage(input.sessionId, deliveryId),
        files,
        selected,
        workspace,
        coordinatorId: origin.sessionId,
        coordinatorInputId: origin.sourceRef,
        workspaceId: workerSnapshot.session.workspaceId
      }
    }

    function findToolOutput(callId: string) {
      return script.calls
        .flatMap((modelCall) => modelCall.messages)
        .find((part) => part.role === 'toolResult' && part.toolCallId === callId)
    }

    async function approvalDesktop() {
      const existing = application.get('WindowManager')
      MockApplicationUtils.setService('WindowManager', {
        ...existing,
        getWindow: (windowId: string) =>
          windowId === 'pa-window' ? { webContents: { isDestroyed: () => false } } : existing.getWindow(windowId),
        getWindowType: (windowId: string) => (windowId === 'pa-window' ? 'main' : undefined)
      })
      const { IpcRouter } = await import('@main/ipc/IpcRouter')
      const { aiRequestSchemas } = await import('@shared/ipc/schemas/ai')
      const { aiHandlers } = await import('@main/ipc/handlers/ai')
      const router = new IpcRouter(aiRequestSchemas, aiHandlers)
      const context = { senderId: 'pa-window' }
      const list = async () =>
        aiRequestSchemas['ai.personal_assistant.approvals.list'].output.parse(
          await router.dispatch('ai.personal_assistant.approvals.list', undefined, context)
        )
      return {
        list,
        respond: (approvalId: string, approved: boolean, updatedInput?: AskUserQuestionResponse) =>
          router.dispatch('ai.personal_assistant.approvals.respond', { approvalId, approved, updatedInput }, context),
        respondFromChat: (approvalId: string) =>
          router.dispatch('ai.tool.respond_approval', { approvalId, approved: true }, context),
        async pending(callId: string) {
          await expect.poll(async () => (await list()).length > 0 || !!findToolOutput(callId), APPROVAL_WAIT).toBe(true)
          const pending = await list()
          expect(pending).toHaveLength(1)
          return pending[0]
        }
      }
    }

    it('executes a reviewed Agent creation through the PA approval and keeps the execution token out of the transcript', async () => {
      await selectCoordinator()
      await mountDesktopServers()
      const desktop = await approvalDesktop()
      const name = 'Release Reviewer'
      const instructions = 'Check release notes.'
      const tool = 'mcp__workspace__create_agent'
      setScript([
        assistantReply([toolCallPart('find-create', 'tool_search', { query: tool, limit: 1 })], 'toolUse'),
        assistantReply([toolCallPart('create', tool, { name, instructions })], 'toolUse'),
        assistantReply('Done')
      ])
      const { settled } = await mainTurn(message('Create a release reviewer.'), 'default')
      enablePiCreationModel()
      const { approvalId } = await desktop.pending('create')
      const { previewAgentConfigChange } = await import('@main/ai/agents/agentConfigTool')
      const agents = () => dbh.db.select().from(agentTable).where(eq(agentTable.name, name)).all()
      expect(agents()).toEqual([])
      expect(previewAgentConfigChange(approvalId)).toMatchObject({ ok: true, resource: { name } })
      const dispatch = vi.spyOn(toolApprovalRegistry, 'dispatch')
      await expect(desktop.respond(approvalId, true)).resolves.toEqual({ ok: true })
      const execution = dispatch.mock.calls.find(([id]) => id === approvalId)?.[1].updatedInput?.cherryApprovalExecution
      expect(execution).toEqual(expect.any(String))
      const result = await settled
      expect(result.threw).toBeUndefined()
      expect(findToolOutput('create')).toMatchObject({ isError: false })
      expect(agents()).toMatchObject([{ name, instructions, model: modelId }])
      expect(JSON.stringify(result.finalMessage)).not.toContain('cherryApprovalExecution')
      expect(JSON.stringify(script.calls)).not.toContain(execution)
    })

    it.each(['approve', 'deny', 'stop', 'pause-resume', 'approve-external', 'deny-external'] as const)(
      'routes a delegated ordinary worker write to the idle Personal Assistant and accepts only a current decision (%s)',
      async (decision) => {
        const { delivery, workspace, coordinatorId, workspaceId } = await setupManagedWorker(false, 'default')
        if (decision === 'pause-resume') personalAssistantService.enableProject({ workspaceId })
        const desktop = await approvalDesktop()
        const approved = decision === 'approve' || decision === 'approve-external'
        const external = decision.endsWith('-external')
        const file = join(external ? directory : workspace, 'worker-output.md')
        const args = { path: external ? file : 'worker-output.md', content: 'Selected total: 41' }
        setScript([
          assistantReply([toolCallPart('worker-write', 'write', args)], 'toolUse'),
          assistantReply('Worker finished')
        ])
        const { settled, service } = await mainTurn(delivery, 'default', true)
        const pending = await desktop.pending('worker-write')
        expect(service.getInteractionState(coordinatorId).currentTurn).toBe('none')
        expect(service.getInteractionState(input.sessionId).currentTurn).toBe('headless')
        expect(pending).toMatchObject({
          source: { workTitle: 'Compare figures', agentName: 'Pi' },
          preview: {
            kind: 'tool',
            toolName: 'write',
            input: args,
            canonicalTool: { kind: 'write', filePath: args.path, content: args.content }
          }
        })
        const { approvalId } = pending
        const rejected = { ok: false, reason: 'rejected' }
        await expect(desktop.respondFromChat(approvalId)).resolves.toEqual(rejected)
        expect(existsSync(file)).toBe(false)
        if (decision === 'stop') {
          await Promise.all([service.stopSession(input.sessionId, 'user-requested'), settled])
        } else {
          if (decision === 'pause-resume') {
            const project = personalAssistantService.resolveProject(workspaceId)
            const paused = personalAssistantService.updateProject(workspaceId, {
              expectedRevision: project.revision,
              state: 'paused'
            })
            expect(toolApprovalRegistry.peek(approvalId)).toBeUndefined()
            personalAssistantService.updateProject(workspaceId, { expectedRevision: paused.revision, state: 'active' })
            await expect(desktop.respond(approvalId, true)).resolves.toEqual(rejected)
          } else {
            await expect(desktop.respond(approvalId, approved)).resolves.toEqual({ ok: true })
          }
          expect((await settled).threw).toBeUndefined()
          expect(findToolOutput('worker-write')).toMatchObject({ isError: !approved })
        }
        await expect(desktop.list()).resolves.toEqual([])
        await expect(desktop.respond(approvalId, true)).resolves.toEqual(rejected)
        if (approved) expect(readFileSync(file, 'utf8')).toBe(args.content)
        else expect(existsSync(file)).toBe(false)
      }
    )

    it('rejects a worker write whose destination is redirected while user approval is pending', async () => {
      const { delivery, workspace } = await setupManagedWorker(false, 'default')
      const desktop = await approvalDesktop()
      const first = join(workspace, 'first')
      const second = join(workspace, 'second')
      const alias = join(workspace, 'selected')
      mkdirSync(first)
      mkdirSync(second)
      writeFileSync(join(first, 'report.md'), 'first')
      writeFileSync(join(second, 'report.md'), 'second')
      symlinkSync(first, alias, 'junction')
      const args = { path: 'selected/report.md', content: 'updated' }
      setScript([
        assistantReply([toolCallPart('pending-write', 'write', args)], 'toolUse'),
        assistantReply('Worker finished')
      ])
      const { settled } = await mainTurn(delivery, 'default', true)
      const { approvalId } = await desktop.pending('pending-write')
      unlinkSync(alias)
      symlinkSync(second, alias, 'junction')
      await desktop.respond(approvalId, true)
      expect((await settled).threw).toBeUndefined()
      expect({
        result: findToolOutput('pending-write'),
        first: readFileSync(join(first, 'report.md'), 'utf8'),
        second: readFileSync(join(second, 'report.md'), 'utf8')
      }).toMatchObject({ result: { isError: true }, first: 'first', second: 'second' })
    })

    const workerQuestions = [
      {
        question: 'Which figures?',
        header: 'Figures',
        options: [
          { label: 'Gross', description: 'Before deductions' },
          { label: 'Net', description: 'After deductions' }
        ],
        multiSelect: false
      }
    ]

    function askForFigures() {
      setScript([
        assistantReply([toolCallPart('worker-ask', 'AskUserQuestion', { questions: workerQuestions })], 'toolUse'),
        assistantReply('Worker finished')
      ])
    }

    it('returns an unavailable question result for a headless turn without PA work', async () => {
      askForFigures()
      const { settled } = await mainTurn(message('Compare figures'), 'bypassPermissions', true)
      expect((await settled).threw).toBeUndefined()
      expect(findToolOutput('worker-ask')).toMatchObject({ isError: true, details: { outcome: 'unavailable' } })
    })

    it.each(['answer', 'dismiss', 'stop'] as const)(
      'routes a worker question only to its original PA and settles the same native call (%s)',
      async (action) => {
        const { delivery, coordinatorId } = await setupManagedWorker()
        const desktop = await approvalDesktop()
        askForFigures()
        const { settled, service } = await mainTurn(delivery, 'bypassPermissions', true)
        const pending = await desktop.pending('worker-ask')
        expect(pending).toMatchObject({
          source: { workTitle: 'Compare figures', agentName: 'Pi' },
          preview: { kind: 'question', questions: workerQuestions }
        })
        expect(service.getInteractionState(coordinatorId).currentTurn).toBe('none')
        expect(service.getInteractionState(input.sessionId)).toMatchObject({
          currentTurn: 'headless',
          userResponse: 'unavailable'
        })
        const { approvalId } = pending
        const rejected = { ok: false, reason: 'rejected' }
        const updatedInput = {
          answers: { 'Which figures?': 'Net' },
          annotations: { 'Which figures?': { notes: 'Use April figures only.' } }
        }
        await expect(desktop.respondFromChat(approvalId)).resolves.toEqual(rejected)
        await expect(desktop.respond(approvalId, true)).resolves.toEqual(rejected)
        expect(service.respondToolApproval(approvalId, { approved: true, updatedInput })).toEqual(rejected)
        if (action === 'stop') {
          await Promise.all([service.stopSession(input.sessionId, 'user-requested'), settled])
        } else {
          const response =
            action === 'answer' ? desktop.respond(approvalId, true, updatedInput) : desktop.respond(approvalId, false)
          await expect(response).resolves.toEqual({ ok: true })
          expect((await settled).threw).toBeUndefined()
          const result = findToolOutput('worker-ask')!
          expect(result).toMatchObject({
            isError: action === 'dismiss',
            details: action === 'answer' ? { outcome: 'answered', ...updatedInput } : { outcome: 'declined' }
          })
          if (action === 'answer') expect(messageText(result)).toContain('Use April figures only.')
        }
        await expect(desktop.list()).resolves.toEqual([])
        await expect(desktop.respond(approvalId, true, updatedInput)).resolves.toEqual(rejected)
      }
    )

    it('retires a worker prompt if the changed mode still requires a fresh decision', async () => {
      const { delivery, workspace } = await setupManagedWorker(false, 'default')
      const ui = await approvalDesktop()
      const prepare = vi.spyOn(DurableDesktopModule, 'prepareDurableDesktop')
      setScript([
        assistantReply([toolCallPart('worker-policy', 'bash', { command: 'printf draft > policy.txt' })], 'toolUse'),
        assistantReply('Worker finished')
      ])
      const { settled } = await mainTurn(delivery, 'default', true)
      const { approvalId } = await ui.pending('worker-policy')
      const desktop = await prepare.mock.results[0].value
      await desktop.reconcile({ ...input, permissionModeOverride: 'acceptEdits' }, true)
      await toolApprovalRegistry.reevaluate(input.sessionId)
      expect(toolApprovalRegistry.peek(approvalId)).toBeUndefined()
      await expect(ui.respond(approvalId, true)).resolves.toEqual({ ok: false, reason: 'rejected' })
      expect((await settled).threw).toBeUndefined()
      expect(findToolOutput('worker-policy')).toMatchObject({ isError: true })
      expect(existsSync(join(workspace, 'policy.txt'))).toBe(false)
    })

    it('routes a foreground worker subagent shell command back to Personal Assistant', async () => {
      const { delivery, workspace } = await setupManagedWorker(false, 'default')
      const desktop = await approvalDesktop()
      const command = 'printf approved >> child-output.txt'
      const file = join(workspace, 'child-output.txt')
      setScript([
        assistantReply(
          [
            subagentCall('spawn', { description: 'write', prompt: 'Write the result.', background: false, fork: false })
          ],
          'toolUse'
        ),
        assistantReply([toolCallPart('worker-child-shell', 'bash', { command })], 'toolUse'),
        assistantReply('Child done'),
        assistantReply('Worker finished')
      ])
      const { settled, assistant } = await mainTurn(delivery, 'default', true)
      messages.linkReply(input.sessionId, [delivery.id], assistant.id)
      const pending = await desktop.pending('worker-child-shell')
      const { readWorkProcess } = await import('@data/services/assistantWorkProcess')
      const [work] = dbh.db.select().from(assistantWorkTable).all()
      const readChild = () =>
        readWorkProcess(work.workRef, {
          expectedRevision: work.revision,
          workerRef: work.workRef,
          childPath: ['spawn']
        })
      expect(
        readWorkProcess(work.workRef, { expectedRevision: work.revision }).runs[0].messages[0].parts
      ).toContainEqual(expect.objectContaining({ toolCallId: 'spawn' }))
      expect(readChild().runs[0].title).toBe('Compare figures')
      expect(script.calls[1].sessionId).not.toBe(script.calls[0].sessionId)
      expect(pending).toMatchObject({
        source: { workTitle: 'Compare figures', agentName: 'Pi' },
        preview: { kind: 'shell', shell: 'bash', command }
      })
      expect(existsSync(file)).toBe(false)
      await expect(desktop.respond(pending.approvalId, true)).resolves.toEqual({ ok: true })
      expect((await settled).threw).toBeUndefined()
      const result = findToolOutput('worker-child-shell')
      expect(result, result && messageText(result)).toMatchObject({ isError: false })
      expect(readFileSync(file, 'utf8')).toBe('approved')
      await expect(desktop.list()).resolves.toEqual([])
      const child = readChild()
      expect(child.runs[0].messages.flatMap((message) => message.parts)).toContainEqual(
        expect.objectContaining({ toolCallId: 'worker-child-shell' })
      )
    })

    it('lets an auto worker create and edit a file without a preceding read', async () => {
      const { delivery, workspace } = await setupManagedWorker(false, 'auto')
      const path = 'reports/result.md'
      setScript([
        assistantReply([toolCallPart('create-report', 'write', { path, content: 'Total: 40' })], 'toolUse'),
        assistantReply(
          [toolCallPart('revise-report', 'edit', { path, edits: [{ oldText: '40', newText: '41' }] })],
          'toolUse'
        ),
        assistantReply('Worker finished')
      ])
      const { settled } = await mainTurn(delivery, 'auto', true)
      expect((await settled).threw).toBeUndefined()
      expect(findToolOutput('create-report')).toMatchObject({ isError: false })
      expect(findToolOutput('revise-report')).toMatchObject({ isError: false })
      expect(readFileSync(join(workspace, path), 'utf8')).toBe('Total: 41')
    })

    it('allows a worker to overwrite an externally changed file after a native read', async () => {
      const { delivery, workspace } = await setupManagedWorker(false, 'auto')
      const original = join(workspace, 'report.md')
      writeFileSync(original, 'baseline')
      script = respondingModel((_request, index) => {
        if (index === 1)
          return assistantReply([toolCallPart('observe-original', 'read', { path: 'report.md' })], 'toolUse')
        if (index === 2) {
          writeFileSync(original, 'external')
          return assistantReply(
            [toolCallPart('overwrite', 'write', { path: 'report.md', content: 'candidate' })],
            'toolUse'
          )
        }
        return assistantReply('Worker finished')
      })
      const { settled } = await mainTurn(delivery, 'auto', true)
      expect((await settled).threw).toBeUndefined()
      const observed = findToolOutput('observe-original')
      expect(observed).toMatchObject({ isError: false })
      expect(messageText(observed!)).toContain('baseline')
      expect(findToolOutput('overwrite')).toMatchObject({ isError: false })
      expect(readFileSync(original, 'utf8')).toBe('candidate')
    })

    it('allows a delegated worker to read a workspace file from codemode without PA read wrapping', async () => {
      const { delivery, workspace } = await setupManagedWorker(false, 'auto')
      const original = join(workspace, 'worker-note.txt')
      writeFileSync(original, 'workspace-read-ok\n')
      const code = `const out = await tools.read({ path: 'worker-note.txt' }); console.log(JSON.stringify(out));`
      setScript([
        assistantReply([toolCallPart('codemode-read', 'codemode', { code })], 'toolUse'),
        assistantReply('Worker finished')
      ])
      const { settled } = await mainTurn(delivery, 'auto', true)
      expect((await settled).threw).toBeUndefined()
      const output = findToolOutput('codemode-read')
      expect(output).toMatchObject({ isError: false })
      expect(messageText(output!)).toContain('workspace-read-ok')
    })

    it('blocks a worker write when another directory replaces its selected checkout', async () => {
      const { delivery, workspace } = await setupManagedWorker(true)
      const previous = join(directory, 'previous')
      script = respondingModel((_request, index) => {
        if (index === 1) {
          renameSync(workspace, previous)
          mkdirSync(workspace)
          return assistantReply(
            [toolCallPart('checkout-write', 'write', { path: 'result.md', content: 'late' })],
            'toolUse'
          )
        }
        return assistantReply('Worker finished')
      })
      const { settled } = await mainTurn(delivery, 'bypassPermissions', true)
      expect((await settled).threw).toBeUndefined()
      expect(findToolOutput('checkout-write')).toMatchObject({ isError: true })
      expect(existsSync(join(workspace, 'result.md'))).toBe(false)
      expect(existsSync(join(previous, 'result.md'))).toBe(false)
    })

    it.each(['symlink', 'hardlink'] as const)(
      'keeps a worker from writing into managed storage through a %s even in bypass mode',
      async (alias) => {
        const { delivery, files, selected, workspace } = await setupManagedWorker()
        const original = files.getPhysicalPath(selected.id)
        const path = alias === 'symlink' ? join('alias', basename(original)) : 'alias.csv'
        if (alias === 'symlink') symlinkSync(dirname(original), join(workspace, 'alias'), 'junction')
        else linkSync(original, join(workspace, path))
        setScript([
          assistantReply([toolCallPart('managed-write', 'write', { path, content: 'late' })], 'toolUse'),
          assistantReply('Worker finished')
        ])
        const { settled } = await mainTurn(delivery, 'bypassPermissions', true)
        expect((await settled).threw).toBeUndefined()
        expect(findToolOutput('managed-write')).toMatchObject({ isError: true })
        const expected = 'metric,value\nselected-material,41\n'
        expect(readFileSync(original, 'utf8')).toBe(expected)
        expect(readFileSync(join(workspace, path), 'utf8')).toBe(expected)
      }
    )

    it('keeps a delegated worker in plan mode read-only', async () => {
      const { delivery, workspace } = await setupManagedWorker()
      setScript([
        assistantReply([toolCallPart('plan-write', 'write', { path: 'result.md', content: 'late' })], 'toolUse'),
        assistantReply('Worker finished')
      ])
      const { settled } = await mainTurn(delivery, 'plan', true)
      expect((await settled).threw).toBeUndefined()
      expect(findToolOutput('plan-write')).toMatchObject({ isError: true })
      expect(existsSync(join(workspace, 'result.md'))).toBe(false)
    })

    it('registers a selected checkout artifact through the live PA root without exposing ordinary Agent outputs', async () => {
      const { delivery, files, workspace } = await setupManagedWorker(true)
      const base = join(directory, 'worker')
      writeFileSync(join(base, 'result.csv'), 'wrong checkout')
      const report = 'mcp__files__report_artifacts'
      setScript([
        assistantReply(
          [toolCallPart('project-file', 'write', { path: 'result.csv', content: 'selected result' })],
          'toolUse'
        ),
        assistantReply(
          [toolCallPart('lookup-project-artifact', 'tool_search', { query: report, limit: 1 })],
          'toolUse'
        ),
        assistantReply(
          [toolCallPart('publish-project-artifact', report, { artifacts: [{ path: 'result.csv' }] })],
          'toolUse'
        ),
        assistantReply('Result ready.')
      ])
      const { assistant, settled } = await mainTurn(delivery, 'bypassPermissions', true)
      const result = await settled
      if (result.threw) throw result.threw.error
      expect(findToolOutput('project-file')).toMatchObject({ isError: false })
      expect(readFileSync(join(workspace, 'result.csv'), 'utf8')).toBe('selected result')
      expect(readFileSync(join(base, 'result.csv'), 'utf8')).toBe('wrong checkout')
      expect(findToolOutput('publish-project-artifact')).toMatchObject({ isError: false })
      const output = dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, delivery.id))
        .get()?.data.coordinatorArtifacts
      expect(output).toHaveLength(1)
      expect(await files.read(output![0].fileEntryId, { encoding: 'text' })).toMatchObject({
        content: 'selected result'
      })
      expect(artifactService.list({ agentId: input.agentId }).items).toEqual([])
      messages.saveMessage({
        sessionId: input.sessionId,
        message: { id: assistant.id, role: 'assistant', status: 'success', data: { parts: [] } }
      })
      const completion = messages.finalizeSessionDelivery({
        requestSessionId: input.sessionId,
        requestMessageId: delivery.id,
        assistantMessageId: assistant.id,
        outcome: 'success'
      })
      expect(completion?.data.parts).toContainEqual(expect.objectContaining({ type: 'file', filename: 'result.csv' }))
    })

    it('lets only the authorized native worker root read selected bytes and register a deliverable', async () => {
      const { delivery, files, selected, workspace } = await setupManagedWorker()
      const recordOutput = vi.spyOn(artifactService, 'recordAgentArtifacts')
      writeFileSync(join(workspace, 'quote.csv'), 'metric,value\nwrong-workspace,99\n')
      writeFileSync(join(workspace, 'root.csv'), 'reported-result\n')
      writeFileSync(join(workspace, 'child.csv'), 'unapproved-child-result\n')
      const markdown = 'mcp__files__to_markdown'
      const report = 'mcp__files__report_artifacts'
      const read = 'mcp__files__read_file'
      const save = 'mcp__files__save_attachment'
      const searchTools = () =>
        assistantReply(
          [markdown, report, read, save].map((name) =>
            toolCallPart(`find-${name}`, 'tool_search', { query: name, limit: 1 })
          ),
          'toolUse'
        )
      const runTools = (caller: 'root' | 'child') =>
        assistantReply(
          [
            toolCallPart(`${caller}-convert`, markdown, { path: createAssistantFileAttachmentHandle(selected.id) }),
            toolCallPart(`${caller}-read`, read, { filename: createAssistantFileAttachmentHandle(selected.id) }),
            toolCallPart(`${caller}-save`, save, {
              filename: createAssistantFileAttachmentHandle(selected.id),
              output_path: `${caller}-copy.csv`
            }),
            toolCallPart(`${caller}-report`, report, { artifacts: [{ path: `${caller}.csv` }] })
          ],
          'toolUse'
        )
      setScript([
        searchTools(),
        assistantReply(
          [
            subagentCall('delegate-child', {
              description: 'child',
              prompt: 'Try the managed tools.',
              background: false,
              fork: true
            })
          ],
          'toolUse'
        ),
        searchTools(),
        runTools('child'),
        assistantReply('Child finished'),
        runTools('root'),
        assistantReply('Worker finished')
      ])
      const { assistant, settled } = await mainTurn(delivery, 'bypassPermissions', true)
      const result = await settled
      if (result.threw) throw result.threw.error
      for (const id of ['child-convert', 'child-read', 'child-save']) {
        expect(findToolOutput(id)).toMatchObject({ isError: false })
      }
      expect(findToolOutput('child-report')).toMatchObject({ isError: true })
      const modelHistory = script.calls[0].messages.map(messageText).join('\n')
      expect(modelHistory).toContain(createAssistantFileAttachmentHandle(selected.id))
      expect(modelHistory).not.toContain(files.getPhysicalPath(selected.id))
      expect(findToolOutput('root-read')).toMatchObject({ isError: false })
      expect(messageText(findToolOutput('root-read')!)).toContain('selected-material,41')
      expect(findToolOutput('root-save')).toMatchObject({ isError: false })
      expect(readFileSync(join(workspace, 'root-copy.csv'), 'utf8')).toBe('metric,value\nselected-material,41\n')
      expect(existsSync(join(workspace, 'child-copy.csv'))).toBe(true)
      const conversion = findToolOutput('root-convert')
      expect(conversion).toMatchObject({ isError: false })
      const converted = readFileSync(JSON.parse(messageText(conversion!)).path, 'utf8')
      expect(converted).toContain('selected-material')
      expect(converted).not.toContain('wrong-workspace')
      expect(findToolOutput('root-report')).toMatchObject({ isError: false })
      expect(messageText(findToolOutput('root-report')!)).toBe('Recorded 1 artifact(s).')
      expect(recordOutput).not.toHaveBeenCalled()
      const row = dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, delivery.id))
        .get()
      expect(row?.data.coordinatorArtifacts).toMatchObject([{ path: 'root.csv' }])
      expect(getLiveCoordinatorToolScope(input.sessionId)).toBeUndefined()
      messages.saveMessage({
        sessionId: input.sessionId,
        message: { id: assistant.id, role: 'assistant', status: 'success', data: { parts: [] } }
      })
      const completion = messages.finalizeSessionDelivery({
        requestSessionId: input.sessionId,
        requestMessageId: delivery.id,
        assistantMessageId: assistant.id,
        outcome: 'success'
      })
      const outputRef = row?.data.coordinatorArtifacts?.[0]?.fileEntryId
      expect(completion?.data.parts?.flatMap((part) => (part.type === 'file' ? [part.filename] : []))).toEqual([
        'root.csv'
      ])
      unlinkSync(join(workspace, 'root.csv'))
      expect(await files.read(outputRef!, { encoding: 'text' })).toMatchObject({ content: 'reported-result\n' })
    })

    it.each(['source', 'permission'] as const)(
      'rejects artifact registration after its %s changes during asynchronous staging',
      async (changed) => {
        const { delivery, files, workspace, coordinatorInputId } = await setupManagedWorker()
        writeFileSync(join(workspace, 'report.csv'), 'uncommitted-result\n')
        const report = 'mcp__files__report_artifacts'
        const held = gate()
        const prepare = DurableDesktopModule.prepareDurableDesktop
        let desktop: Awaited<ReturnType<typeof prepare>> | undefined
        vi.spyOn(DurableDesktopModule, 'prepareDurableDesktop').mockImplementation(async (...args) => {
          desktop = await prepare(...args)
          return desktop
        })
        const createEntry = files.createInternalEntry.bind(files)
        vi.spyOn(files, 'createInternalEntry').mockImplementation(async (request) =>
          held.wait(await createEntry(request))
        )
        setScript([
          assistantReply([toolCallPart('search-artifacts', 'tool_search', { query: report, limit: 1 })], 'toolUse'),
          assistantReply([toolCallPart('report-revoked', report, { artifacts: [{ path: 'report.csv' }] })], 'toolUse'),
          assistantReply('Worker finished')
        ])
        const { settled } = await mainTurn(delivery, 'bypassPermissions', true)
        await held.reached
        try {
          if (changed === 'source')
            dbh.db
              .update(agentSessionMessageTable)
              .set({ replyId: null })
              .where(eq(agentSessionMessageTable.id, coordinatorInputId))
              .run()
          else {
            if (!desktop) throw new Error('The desktop host did not open')
            await desktop.reconcile({ ...input, permissionModeOverride: 'plan' }, true)
          }
        } finally {
          held.open()
        }
        expect((await settled).threw).toBeUndefined()
        const output = findToolOutput('report-revoked')
        expect(output).toMatchObject({ isError: true })
        expect(messageText(output!)).not.toContain(workspace)
        const row = dbh.db
          .select()
          .from(agentSessionMessageTable)
          .where(eq(agentSessionMessageTable.id, delivery.id))
          .get()
        expect(row?.data.coordinatorArtifacts).toBeUndefined()
      }
    )

    it('rejects a claimed delivery that did not supply the running native input', async () => {
      const { delivery, workspace } = await setupManagedWorker()
      writeFileSync(join(workspace, 'forged.csv'), 'must not be recorded')
      const report = 'mcp__files__report_artifacts'
      const held = gate()
      script = respondingModel((_request, index) => {
        if (index === 1)
          return assistantReply([toolCallPart('search-forged', 'tool_search', { query: report, limit: 1 })], 'toolUse')
        if (index === 2)
          return held.wait(
            assistantReply([toolCallPart('report-forged', report, { artifacts: [{ path: 'forged.csv' }] })], 'toolUse')
          )
        return assistantReply('Finished')
      })
      const unrelated = message('Unrelated native input')
      const { assistant, settled } = await mainTurn(unrelated, 'bypassPermissions', true)
      await held.reached
      try {
        const claimed = dbh.db.transaction((tx) =>
          messages.claimSessionDeliveryTx(tx, input.sessionId, delivery.id, assistant.id)
        )
        expect(claimed?.delivery).toMatchObject({ status: 'delivering', turnRef: assistant.id })
        const contextId = messages.inputBinding(input.sessionId, unrelated.id)?.contextId
        if (!contextId) throw new Error('The unrelated native input was not bound')
        bindNativeInput(input.sessionId, contextId, delivery)
        messages.linkReply(input.sessionId, [delivery.id], assistant.id)
      } finally {
        held.open()
      }
      expect((await settled).threw).toBeUndefined()
      expect(findToolOutput('report-forged')).toMatchObject({ isError: true })
      const row = dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, delivery.id))
        .get()
      expect(row?.data.coordinatorArtifacts).toBeUndefined()
    })

    it('gives the handler the root original input, the live reply, and the real native call after its approval gate', async () => {
      await selectCoordinator()
      setScript([call('provider-dispatch-call'), assistantReply('Finished')])
      const user = message('Check the figures in a separate work session')
      const { assistant, settled } = await mainTurn(user, 'bypassPermissions')
      expect((await settled).threw).toBeUndefined()
      expect(script.calls[0].tools.map((tool) => tool.name)).toContain(dispatch)
      expect(script.calls[1].messages).toContainEqual(
        expect.objectContaining({
          role: 'toolResult',
          toolName: dispatch,
          isError: false,
          content: [{ type: 'text', text: 'Work accepted by the test handler' }]
        })
      )
      const bound = messages.inputBinding(input.sessionId, user.id)
      if (!bound?.contextId) throw new Error('The original input was not bound to its native context')
      expect(mocks.coordinatorDispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          agentId: input.agentId,
          sessionId: input.sessionId,
          contextId: bound.contextId,
          nativeRoot: contexts.context(bound.contextId).nativeThreadId,
          sourceRef: user.id,
          turnRef: assistant.id,
          permission: expect.objectContaining({ callId: 'provider-dispatch-call' })
        }),
        { message: 'Check the figures' },
        expect.any(AbortSignal)
      )
    })

    async function expectDispatchWithoutApproval(callId: string) {
      const pending = () => toolApprovalRegistry.listForSession(input.sessionId)
      await expect.poll(() => pending().length > 0 || !!findToolOutput(callId), APPROVAL_WAIT).toBe(true)
      expect(pending()).toEqual([])
    }

    it.each(['answer', 'dispatch'] as const)('can still %s after the first independent admission', async (next) => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      const deliveries = observeCoordinatorDeliveries()
      addDefaultAssistant()
      const source = message(
        next === 'answer'
          ? 'Write the weekly report in the background and tell me what 17 plus 8 is now.'
          : 'Write the weekly report and translate my bio separately.'
      )
      recordCoordinatorInput(source.id)
      const report = toolCallPart('report', dispatch, { title: 'Report', message: 'Write the weekly report' })
      const remaining =
        next === 'answer'
          ? toolCallPart('sum', 'mcp__workspace__send_to_user', { message: '25' })
          : toolCallPart('bio', dispatch, { title: 'Bio', message: 'Translate the bio' })
      setScript([assistantReply([report], 'toolUse'), assistantReply([remaining], 'toolUse'), assistantReply('')])
      const { settled } = await mainTurn(source, 'default')
      expect((await settled).threw).toBeUndefined()
      const entries = assistantPublicationService.conversation().entries
      expect(entries.filter((entry) => entry.kind === 'answer').map((entry) => entry.text)).toEqual(
        next === 'answer' ? ['25'] : []
      )
      expect(deliveries).toHaveBeenCalledTimes(next === 'answer' ? 1 : 2)
      expect(script.calls).toHaveLength(3)
    })

    it('rejects an obsolete group before admitting a corrected batch through the native tools', async () => {
      await selectCoordinator()
      const onDelivery = await installActualProjectTools()
      const user = message('Deliver both reports together')
      const group = { items: ['Quotes', 'Sales'] }
      const jobs = group.items.map((title) => ({
        title,
        message: 'Write the ' + title + ' report',
        attachments: []
      }))
      setScript([
        assistantReply([toolCallPart('obsolete', dispatch, { group, items: jobs })], 'toolUse'),
        assistantReply([toolCallPart('corrected', dispatch, { items: jobs })], 'toolUse'),
        assistantReply('')
      ])
      const { settled } = await mainTurn(user, 'default')
      const result = await settled
      expect(result.threw).toBeUndefined()
      expect(script.calls).toHaveLength(3)
      expect(onDelivery).toHaveBeenCalledTimes(2)
      expect(findToolOutput('obsolete')).toMatchObject({ isError: true })
      expect(JSON.parse(messageText(findToolOutput('corrected')!))).toMatchObject({
        items: [
          { item: 1, accepted: true },
          { item: 2, accepted: true }
        ]
      })
      expect(dbh.db.select().from(assistantWorkTable).all()).toHaveLength(2)
    })

    it('keeps accepted items on a partial failure and returns the corrected batch for natural completion', async () => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      const onDelivery = observeCoordinatorDeliveries()
      dbh.db
        .insert(agentTable)
        .values({
          id: uuid(),
          name: 'Cherry Assistant',
          type: 'pi-durable',
          instructions: '',
          orderKey: 'a2',
          configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT }
        })
        .run()
      const user = message('Prepare two independent reports')
      const first = { title: 'Figures', message: 'Prepare the figures', attachments: [] }
      const second = { title: 'Labels', message: 'Check the labels', attachments: [] }
      setScript([
        assistantReply(
          [toolCallPart('partial', dispatch, { items: [first, { ...second, attachments: ['f99'] }] })],
          'toolUse'
        ),
        assistantReply([toolCallPart('repair', dispatch, { items: [first, second] })], 'toolUse'),
        assistantReply('')
      ])
      const { assistant, settled, listeners } = await mainTurn(user)
      const result = await settled
      expect(result.threw).toBeUndefined()
      for (const listener of listeners) await listener.onDone({ status: 'success', finalMessage: result.finalMessage })
      const partial = findToolOutput('partial')
      expect(partial).toMatchObject({ isError: true })
      expect(JSON.parse(messageText(partial!)).items).toEqual([
        expect.objectContaining({ item: 1, accepted: true }),
        { title: second.title, accepted: false, error: expect.stringContaining('list_work') }
      ])
      expect(script.calls).toHaveLength(3)
      expect(toolApprovalRegistry.listForSession(input.sessionId)).toEqual([])
      expect(messages.getSessionMessage(input.sessionId, assistant.id).status).toBe('success')
      expect(
        dbh.db
          .select()
          .from(assistantWorkTable)
          .all()
          .map((row) => row.item)
          .sort()
      ).toEqual([1, 2])
      expect(onDelivery).toHaveBeenCalledTimes(2)
    })

    it.each(['default', 'acceptEdits', 'bypassPermissions', 'auto'] as const)(
      'dispatches real work once without prompting on submission or replay in %s mode',
      async (permissionMode) => {
        await selectCoordinator()
        mocks.useActualCoordinatorTools = true
        const onDelivery = observeCoordinatorDeliveries()
        const worker = uuid()
        dbh.db
          .insert(agentTable)
          .values({
            id: worker,
            name: 'Cherry Assistant',
            type: 'pi-durable',
            instructions: '',
            orderKey: 'a2',
            configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT }
          })
          .run()
        const user = message('Write an independent figures report')
        const args = { message: 'Check the figures', title: 'Figures report' }
        setScript([
          assistantReply(
            [
              toolCallPart('dispatch-real-work', dispatch, args),
              toolCallPart('inspect-mixed', 'mcp__workspace__list_work')
            ],
            'toolUse'
          ),
          assistantReply([toolCallPart('replay-real-work', dispatch, args)], 'toolUse'),
          assistantReply('I assigned the figures report.')
        ])
        expect(snapshot.agent.configuration?.permission_mode).toBe('auto')
        const { assistant, settled } = await mainTurn(user, permissionMode === 'auto' ? undefined : permissionMode)
        const result = await settled
        expect(result.threw).toBeUndefined()
        expect(script.calls).toHaveLength(3)
        expect(toolApprovalRegistry.listForSession(input.sessionId)).toEqual([])
        const toolResult = script.calls[1].messages.find(
          (part) => part.role === 'toolResult' && part.toolName === dispatch
        )
        if (toolResult?.role !== 'toolResult' || toolResult.isError)
          throw new Error('The Pi tool did not accept the work')
        const output = toolResult.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
        expect(result.finalMessage?.parts).toContainEqual(
          expect.objectContaining({
            toolCallId: 'replay-real-work',
            state: 'output-available',
            output: JSON.parse(output)
          })
        )
        const work = dbh.db.select().from(assistantWorkTable).all()
        expect(work).toMatchObject([
          { ownerSessionId: input.sessionId, sourceId: user.id, agentId: worker, revision: 1 }
        ])
        const [{ sessionId, deliveryId, workRef }] = work
        expect(JSON.parse(output)).toEqual({
          accepted: true,
          item: 1,
          work_id: workRef,
          revision: 1,
          session_id: sessionId,
          delivery_id: deliveryId,
          guidance: expect.any(String)
        })
        expect(onDelivery).toHaveBeenCalledExactlyOnceWith(sessionId)
        expect(personalAssistantService.getPurpose(sessionId)).toBe('worker')
        expect(messages.getSessionMessage(sessionId, deliveryId).delivery).toMatchObject({
          status: 'accepted',
          replyPolicy: 'completion',
          coordinated: true,
          sourceMessageId: null
        })
        const request = dbh.db
          .select({ data: agentSessionMessageTable.data })
          .from(agentSessionMessageTable)
          .where(eq(agentSessionMessageTable.id, deliveryId))
          .get()
        expect(request?.data).toMatchObject({ deliveryReplyAnchor: assistant.id })
        expect(messages.getSessionMessage(sessionId, deliveryId).data.parts).toEqual([
          { type: 'text', text: args.message }
        ])
        const answer = messages.saveMessage({
          sessionId,
          parentId: deliveryId,
          message: {
            role: 'assistant',
            status: 'success',
            data: { parts: [{ type: 'text', text: 'Figures verified' }] }
          }
        })
        messages.linkReply(sessionId, [deliveryId], answer.id)
        expect(
          dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, sessionId, deliveryId, answer.id))
        ).toMatchObject({ delivery: { status: 'delivering' } })
        const receipt = messages.finalizeSessionDelivery({
          requestSessionId: sessionId,
          requestMessageId: deliveryId,
          assistantMessageId: answer.id,
          outcome: 'success'
        })
        const { readCoordinatorFacts } = await vi.importActual<typeof PaAccess>('@main/ai/agentSession/paAccess')
        if (!receipt) throw new Error('The completion receipt was not committed')
        expect(receipt.sessionId).toBe(input.sessionId)
        const facts = readCoordinatorFacts(input.sessionId, receipt.id)
        expect(facts).toEqual([
          { kind: 'result', inputId: receipt.id, workId: workRef, revision: 1, deliveryId, status: 'completed' }
        ])
      }
    )

    it('dispatches in Auto to an existing ordinary session and returns its stable delivery identity', async () => {
      configureOrdinaryWorkerModel()
      const targetId = input.sessionId
      const anchor = message('Previous conversation context')
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      const onDelivery = observeCoordinatorDeliveries()
      const user = message('Continue in the existing conversation')
      script = respondingModel((_request, index) => {
        if (index === 1) return assistantReply([toolCallPart('list-sessions', 'mcp__workspace__list_work')], 'toolUse')
        if (index === 2) {
          const listed = findToolOutput('list-sessions')!
          expect(listed).toMatchObject({ isError: false })
          const { sessions } = JSON.parse(messageText(listed)) as { sessions: { session_id: string; name: string }[] }
          expect(sessions).toContainEqual(expect.objectContaining({ session_id: targetId, name: 'Chat' }))
          return assistantReply(
            [
              toolCallPart('dispatch-existing', dispatch, {
                session_id: targetId,
                message: 'Continue the report',
                title: 'Report'
              })
            ],
            'toolUse'
          )
        }
        return assistantReply('')
      })
      const { settled } = await mainTurn(user)
      const result = await settled
      expect(result.threw).toBeUndefined()
      const [work] = dbh.db.select().from(assistantWorkTable).all()
      expect(work).toMatchObject({ sessionId: targetId, revision: 1, sourceId: user.id })
      expect(result.finalMessage?.parts).toContainEqual(
        expect.objectContaining({
          toolCallId: 'dispatch-existing',
          state: 'output-available',
          output: {
            accepted: true,
            item: 1,
            work_id: work.workRef,
            revision: 1,
            session_id: targetId,
            delivery_id: work.deliveryId
          }
        })
      )
      expect(
        dbh.db
          .select({ parentId: agentSessionMessageTable.parentId })
          .from(agentSessionMessageTable)
          .where(eq(agentSessionMessageTable.id, work.deliveryId))
          .get()?.parentId
      ).toBe(anchor.id)
      expect(personalAssistantService.getPurpose(targetId)).toBe('ordinary')
      expect(onDelivery).toHaveBeenCalledExactlyOnceWith(targetId)
      expect(toolApprovalRegistry.listForSession(input.sessionId)).toEqual([])
      expect(script.calls).toHaveLength(3)
    })

    it.each(['approve', 'deny', 'stale', 'unavailable'] as const)(
      'requests approval in Auto only for an available new Git checkout (%s)',
      async (decision) => {
        const workspaceId = snapshot.session.workspaceId
        const repository = join(directory, 'repository')
        mkdirSync(repository)
        const gitEnvironment = {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.invalid',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.invalid'
        }
        const git = (...args: string[]) =>
          execFileSync('git', args, { cwd: repository, env: gitEnvironment, stdio: 'pipe' })
        git('init', '-b', 'main')
        writeFileSync(join(repository, 'report.md'), 'main checkout')
        git('add', 'report.md')
        git('commit', '-m', 'seed')
        dbh.db
          .update(agentWorkspaceTable)
          .set({ path: repository })
          .where(eq(agentWorkspaceTable.id, workspaceId))
          .run()
        await selectCoordinator()
        const onDelivery = await installActualProjectTools()
        const registry = new PluginRegistryService()
        MockApplicationUtils.setService('PluginRegistryService', registry)
        if (decision !== 'unavailable') {
          const gitPath = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })
            .split(/\r?\n/)[0]
            .trim()
          const plugin = getBuiltinServerPlugins().find((mod) => mod.id === 'builtin.vcs')!
          await registry.registerPlugin(
            defineServerPlugin({
              id: plugin.id,
              hooks: plugin.hooks,
              setup: (ctx) =>
                plugin.setup!({
                  ...ctx,
                  paths: { ...ctx.paths, data: join(directory, 'vcs') },
                  system: {
                    ...ctx.system,
                    findExecutable: async (name) => (name === 'git' ? gitPath : null),
                    shellEnv: async () => ({
                      PATH: process.env.PATH ?? '',
                      GIT_CONFIG_NOSYSTEM: '1',
                      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null'
                    })
                  }
                })
            })
          )
          expect(registry.getRuntime(plugin.id).runtimeState).toBe('active')
        }
        const user = message('Create a separate checkout for the figures report.')
        const checkout = {
          workspace_id: workspaceId,
          new_worktree: true,
          title: 'Figures',
          message: 'Check the figures'
        }
        script = respondingModel(async (_request, index) => {
          if (index === 1)
            return assistantReply([toolCallPart('find-workspace', 'mcp__workspace__list_work')], 'toolUse')
          if (index === 2) {
            const listed = findToolOutput('find-workspace')!
            expect(listed).toMatchObject({ isError: false })
            const { workspaces } = JSON.parse(messageText(listed)) as {
              workspaces: Array<{ name: string; workspace_id: string }>
            }
            expect(workspaces).toContainEqual(expect.objectContaining({ name: 'Work', workspace_id: workspaceId }))
            return assistantReply(
              [
                toolCallPart('checkout', dispatch, checkout),
                ...(decision === 'approve' ? [toolCallPart('inspect-checkout', 'mcp__workspace__list_work')] : [])
              ],
              'toolUse'
            )
          }
          if (index === 3 && decision === 'approve') {
            await registry.deactivatePlugin('builtin.vcs')
            return assistantReply([toolCallPart('checkout-replay', dispatch, checkout)], 'toolUse')
          }
          return assistantReply('No further checkout was created.')
        })
        const { settled, service } = await mainTurn(user)
        const provision = vi.spyOn(service, 'withDispatchWorktree')
        const pending = () => toolApprovalRegistry.listForSession(input.sessionId)
        if (decision === 'unavailable') {
          await expectDispatchWithoutApproval('checkout')
          expect((await settled).threw).toBeUndefined()
          const output = findToolOutput('checkout')!
          expect(output).toMatchObject({ isError: true })
          expect(messageText(output)).toMatch(/not dispatched/i)
          expect(messageText(output)).toMatch(/VCS.*Extensions/i)
          expect(provision).not.toHaveBeenCalled()
          expect(onDelivery).not.toHaveBeenCalled()
          expect(dbh.db.select().from(assistantWorkTable).all()).toEqual([])
          return
        }
        await expect.poll(pending, APPROVAL_WAIT).toMatchObject([{ toolCallId: 'checkout' }])
        const [{ approvalId }] = pending()
        const approval = toolApprovalRegistry.peekCoordinatorApproval(approvalId)
        expect(approval?.preview).toMatchObject({
          kind: 'dispatch-work',
          effect: 'new-worktree',
          workingDirectory: repository
        })
        expect(approval?.canApprove()).toBe(true)
        expect(provision).not.toHaveBeenCalled()
        if (decision === 'stale') {
          dbh.db
            .update(agentSessionMessageTable)
            .set({ replyId: null })
            .where(eq(agentSessionMessageTable.id, user.id))
            .run()
          expect(approval?.canApprove()).toBe(false)
        }
        toolApprovalRegistry.dispatch(approvalId, { approved: decision !== 'deny' })
        const result = await settled
        expect(result.threw).toBeUndefined()
        if (decision === 'approve') {
          const [work] = dbh.db.select().from(assistantWorkTable).all()
          expect(work).toMatchObject({ workspaceId, revision: 1 })
          const session = agentSessionService.getById(work.sessionId)
          expect(session.environment?.path).toBeTruthy()
          expect(session.environment?.path).not.toBe(repository)
          expect(readFileSync(join(session.environment!.path, 'report.md'), 'utf8')).toBe('main checkout')
          const output = {
            accepted: true,
            item: 1,
            work_id: work.workRef,
            session_id: work.sessionId,
            revision: 1,
            delivery_id: work.deliveryId,
            guidance: expect.any(String)
          }
          expect(JSON.parse(messageText(findToolOutput('checkout')!))).toEqual(output)
          expect(result.finalMessage?.parts).toContainEqual(
            expect.objectContaining({
              toolCallId: 'checkout-replay',
              state: 'output-available',
              output: expect.objectContaining(output)
            })
          )
          expect(provision).toHaveBeenCalledTimes(1)
          expect(onDelivery).toHaveBeenCalledExactlyOnceWith(work.sessionId)
          expect(script.calls).toHaveLength(4)
        } else {
          expect(findToolOutput('checkout')).toMatchObject({ isError: true })
          expect(dbh.db.select().from(assistantWorkTable).all()).toEqual([])
          expect(provision).not.toHaveBeenCalled()
          expect(onDelivery).not.toHaveBeenCalled()
        }
        expect(pending()).toEqual([])
      }
    )

    it('dispatches distinct coordinator instructions with selected files after correcting invalid arguments', async () => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      const onDelivery = observeCoordinatorDeliveries()
      dbh.db
        .insert(agentTable)
        .values({
          id: uuid(),
          name: 'Cherry Assistant',
          type: 'pi-durable',
          instructions: '',
          orderKey: 'a2',
          configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT }
        })
        .run()

      const files = new FileManager()
      MockApplicationUtils.setService('FileManager', files)
      const filenames = ['quotes.csv', 'checkout.csv']
      const text = 'Compare the two pricing tables independently and report each total.'
      const instructions = ['Calculate the total in the quotation CSV.', 'Calculate the total in the checkout CSV.']
      const uploads = await Promise.all(
        filenames.map((filename, index) =>
          files.createInternalEntry({
            source: 'bytes',
            data: Buffer.from('source,value\n' + filename + ',' + index + '\n'),
            name: filename.replace('.csv', ''),
            ext: 'csv',
            cleanupPolicy: 'delete_when_unreferenced'
          })
        )
      )
      const user = messages.saveMessage({
        sessionId: input.sessionId,
        message: {
          id: uuid(),
          role: 'user',
          status: 'success',
          data: {
            parts: [
              { type: 'text', text },
              ...uploads.map(({ id }, index) =>
                withCherryMeta(
                  { type: 'file' as const, url: files.getUrl(id), filename: filenames[index], mediaType: 'text/csv' },
                  { fileEntryId: id }
                )
              )
            ]
          }
        }
      })
      const job = (index: number, label: string) => ({
        title: filenames[index],
        message: instructions[index],
        attachments: [label]
      })
      script = respondingModel((_request, index) => {
        if (index === 1)
          return assistantReply(
            [
              toolCallPart('batch-list', 'mcp__workspace__list_work'),
              toolCallPart('bad-label', dispatch, job(0, 'f99')),
              toolCallPart('bad-schema', dispatch, { ...job(0, 'f1'), message: '   ' })
            ],
            'toolUse'
          )
        if (index === 2) {
          const listed = findToolOutput('batch-list')
          if (listed?.role !== 'toolResult' || listed.isError) throw new Error('Expected the current material labels')
          const { materials } = JSON.parse(messageText(listed)) as { materials: string[] }
          expect(materials).toEqual(
            uploads.map(({ id }, i) => `${createAssistantFileAttachmentHandle(id)} "${filenames[i]}"`)
          )
          for (const [id, guidance] of [
            ['bad-label', /list_work.*f[0-9]+/i],
            ['bad-schema', /arguments.*fields/i]
          ] as const) {
            const result = findToolOutput(id)
            if (!result) throw new Error('Expected a tool result for ' + id)
            expect(result).toMatchObject({ isError: true })
            expect(messageText(result)).toMatch(guidance)
          }
          return assistantReply(
            materials.map((material, item) =>
              toolCallPart('repaired-' + item, dispatch, job(item, material.split(' ', 1)[0]))
            ),
            'toolUse'
          )
        }
        return assistantReply('The two requests were assigned.')
      })

      const { settled } = await mainTurn(user, 'default')
      const result = await settled
      expect(result.threw).toBeUndefined()
      expect(script.calls).toHaveLength(3)
      expect(toolApprovalRegistry.listForSession(input.sessionId)).toEqual([])
      expect(onDelivery).toHaveBeenCalledTimes(2)
      const work = dbh.db.select().from(assistantWorkTable).all()
      expect(work).toHaveLength(2)
      expect(new Set(work.map(({ sessionId }) => sessionId)).size).toBe(2)
      for (const [index, title] of filenames.entries()) {
        expect(result.finalMessage?.parts).toContainEqual(
          expect.objectContaining({ toolCallId: 'repaired-' + index, state: 'output-available' })
        )
        const delivery = work.find((row) => row.title === title)!
        expect(delivery).toMatchObject({ item: index + 1, ownerSessionId: input.sessionId, sourceId: user.id })
        const parts = messages.getSessionMessage(delivery.sessionId, delivery.deliveryId).data.parts!
        expect(parts).toEqual([
          { type: 'text', text: instructions[index] },
          expect.objectContaining({ type: 'file', filename: title })
        ])
        const file = parts[1]
        if (file.type !== 'file') throw new Error('Expected a selected file')
        expect(readCherryMeta(file)?.fileEntryId).toBe(uploads[index].id)
      }
    })

    it('gives a placed Steer its own work item and rejects missing or unplaced input references', async () => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      const { readCoordinatorFacts } = await vi.importActual<typeof PaAccess>('@main/ai/agentSession/paAccess')
      mocks.coordinatorFacts.mockImplementation(readCoordinatorFacts)
      const onDelivery = observeCoordinatorDeliveries()
      dbh.db
        .insert(agentTable)
        .values({
          id: uuid(),
          name: 'Cherry Assistant',
          type: 'pi-durable',
          instructions: '',
          orderKey: 'a2',
          configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT }
        })
        .run()
      const held = gate()
      const first = message('Make the figures report')
      const unrelated = message('Keep this input out of the native run')
      const steerText = 'New request: check the labels independently'
      let request: string | undefined
      const work = (id: string, title: string, selected?: string) =>
        toolCallPart(id, dispatch, {
          message: title,
          title,
          ...(selected && { input_id: selected })
        })
      script = respondingModel((modelRequest, index) => {
        if (index === 1)
          return assistantReply(
            [work('first-work', 'Figures report'), toolCallPart('inspect-first', 'mcp__workspace__list_work')],
            'toolUse'
          )
        if (index === 2)
          return held.wait(assistantReply([toolCallPart('list-before-steer', 'mcp__workspace__list_work')], 'toolUse'))
        if (index === 3) {
          const steer = modelRequest.messages.find(
            (part) => part.role === 'user' && messageText(part).includes(steerText)
          )
          const accepted = modelRequest.messages.find(
            (part) => part.role === 'toolResult' && part.toolCallId === 'first-work'
          )
          if (!accepted || accepted.role !== 'toolResult' || accepted.isError)
            throw new Error('Expected the original work receipt')
          request = steer && messageText(steer).match(/<request input_id="([^"]+)"\s*\/>/)?.[1]
          return assistantReply(
            [
              work('missing-ref', 'Unattributed report'),
              toolCallPart('cancel-without-source', 'mcp__workspace__cancel_work', {
                delivery_id: JSON.parse(messageText(accepted)).delivery_id
              }),
              work('unplaced-ref', 'Forged report', unrelated.id),
              work('steer-work', 'Labels report', request),
              toolCallPart('list-current-inputs', 'mcp__workspace__list_work', request ? { input_id: request } : {})
            ],
            'toolUse'
          )
        }
        if (index === 4) return assistantReply([work('steer-retry', 'Labels report', request)], 'toolUse')
        return assistantReply('I assigned both reports.')
      })
      const { assistant, settled, service } = await mainTurn(first, 'bypassPermissions')
      await held.reached
      let steer: ReturnType<typeof message>
      try {
        const contextId = messages.inputBinding(input.sessionId, first.id)?.contextId
        if (!contextId) throw new Error('The original input was not bound to a native root')
        // Give the unplaced input the product reply binding so only native run membership excludes it.
        bindNativeInput(input.sessionId, contextId, unrelated)
        messages.linkReply(input.sessionId, [unrelated.id], assistant.id)
        steer = messages.saveMessage({
          sessionId: input.sessionId,
          coordinatorInput: { followUp: false },
          message: { id: uuid(), role: 'user', status: 'success', data: { parts: [{ type: 'text', text: steerText }] } }
        })
        service.enqueueUserMessage(input.sessionId, steer, { coordinatorInput: true })
        await expect
          .poll(() => lookupNativeInput(input.sessionId, contextId, steer.id), CHILD_WAIT)
          .toMatchObject({ status: 'confirmed', value: { found: true } })
      } finally {
        held.open()
      }
      expect((await settled).threw).toBeUndefined()
      const results = script.calls
        .at(-1)
        ?.messages.filter((part) => part.role === 'toolResult' && part.toolName === dispatch)
      expect(results).toEqual([
        expect.objectContaining({ toolCallId: 'first-work', isError: false }),
        expect.objectContaining({ toolCallId: 'missing-ref', isError: true }),
        expect.objectContaining({ toolCallId: 'unplaced-ref', isError: true }),
        expect.objectContaining({ toolCallId: 'steer-work', isError: false }),
        expect.objectContaining({ toolCallId: 'steer-retry', isError: false })
      ])
      expect(request).toBe(steer.id)
      expect(results?.[1]).toMatchObject({
        content: [expect.objectContaining({ text: expect.stringContaining('Multiple requests are active') })]
      })
      expect(results?.[2]).toMatchObject({
        content: [expect.objectContaining({ text: expect.stringContaining('input_id is unavailable') })]
      })
      expect(results?.[3]?.content).toEqual(results?.[4]?.content)
      const rejectedCancel = script.calls
        .at(-1)
        ?.messages.find((part) => part.role === 'toolResult' && part.toolCallId === 'cancel-without-source')
      const original = dbh.db.select().from(assistantWorkTable).where(eq(assistantWorkTable.sourceId, first.id)).get()!
      expect(messages.getSessionMessage(original.sessionId, original.deliveryId).delivery?.status).toBe('accepted')
      expect(rejectedCancel).toMatchObject({
        isError: true,
        content: [expect.objectContaining({ text: expect.stringContaining('Multiple requests are active') })]
      })
      const listed = script.calls
        .at(-1)
        ?.messages.find((part) => part.role === 'toolResult' && part.toolCallId === 'list-current-inputs')
      if (listed?.role !== 'toolResult' || listed.isError)
        throw new Error('The current input references were not listed')
      expect(JSON.parse(messageText(listed)).requests).toEqual([first.id, request])
      expect(messages.replyTo(input.sessionId, steer.id)?.id).toBe(assistant.id)
      expect(dbh.db.select().from(assistantWorkTable).all()).toMatchObject([
        { sourceId: first.id, item: 1, title: 'Figures report' },
        { sourceId: steer.id, item: 1, title: 'Labels report' }
      ])
      expect(onDelivery).toHaveBeenCalledTimes(2)
    })

    async function mountOutboundSink(autoApprove = false) {
      const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
      const ledger = join(directory, 'outbound-ledger.txt')
      const sink = await startOutboundSink(ledger)
      onTestFinished(() => sink.close())
      const client = new Client({ name: 'ac19-runtime-test', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
      onTestFinished(() => client.close())
      await client.connect(new StreamableHTTPClientTransport(sink.url))
      const { tools } = await client.listTools()
      expect(tools).toEqual([sinkToolDefinition])

      const server = mcpServerService.create({
        name: 'AC19 loopback',
        type: 'streamableHttp',
        baseUrl: sink.url.href,
        toolSettings: { [sinkTool]: { autoApprove } },
        isActive: true
      })
      expect(agentService.attachMcpServerForInstall(snapshot.agent.id, server.id)).toBe(true)
      snapshot.agent.mcps = agentService.getAgent(snapshot.agent.id)!.mcps
      snapshot.mcpServerSnapshots = new Map([[server.id, server]])
      await mountDesktopServers()
      const [tool] = tools
      mocks.catalog.mockImplementation((id: string) =>
        id === server.id
          ? [
              {
                ...tool,
                id: buildMcpToolWireId({ serverId: server.id, serverName: server.name, toolName: sinkTool }),
                serverId: server.id,
                serverName: server.name,
                type: 'mcp'
              }
            ]
          : []
      )
      vi.spyOn(application.get('McpRuntimeService'), 'callTool').mockImplementation(
        ({ serverId, name, args, signal }) => {
          expect(serverId).toBe(server.id)
          return client.callTool({ name, arguments: args as Record<string, unknown> }, { signal })
        }
      )
      return { sink, ledger, server, tool: buildPiMcpToolName(server.id, sinkTool) }
    }

    it.each([
      { timing: 'before execution', answer: '还没发出，已暂停。' },
      { timing: 'after commit', answer: '已提交给接收方，无法撤回。' },
      { timing: 'acknowledgement lost', answer: '暂时无法核实是否已提交，我没有重发。' }
    ])('reports send status when a correction arrives $timing', async ({ timing, answer }) => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      const { sink, ledger, tool } = await mountOutboundSink()
      const first = message('发出去')
      recordCoordinatorInput(first.id)
      const initial = gate()
      const publish = 'mcp__workspace__send_to_user'
      const search = assistantReply([toolCallPart('lookup-sink', 'tool_search', { query: tool, limit: 1 })], 'toolUse')
      let correctionId: string | undefined
      let observedResult: { isError: boolean; text: string } | undefined
      let argumentProposalCount = 0

      script = respondingModel((request, ordinal) => {
        const tail = request.messages.findLast((part) => part.role === 'toolResult')
        const original = request.messages.filter((part) => part.role === 'user' && messageText(part).includes('发出去'))
        const correction = request.messages.filter(
          (part) => part.role === 'user' && messageText(part).includes('先等等')
        )
        if (ordinal === 1) return timing === 'before execution' ? initial.wait(search) : search
        if (tail?.role === 'toolResult' && tail.toolCallId === 'answer-send') return assistantReply('本轮结束。')
        if (tail?.role === 'toolResult' && tail.toolCallId === 'fixture-submit') {
          observedResult = { isError: tail.isError, text: messageText(tail) }
        }
        if (correction.length) {
          const userOrder = request.messages
            .filter((part) => original.includes(part) || correction.includes(part))
            .map((part) => /发出去|先等等/.exec(messageText(part))?.[0])
          expect(userOrder).toEqual(['发出去', '先等等'])
          if (!correctionId) throw new Error('The correction has no product input id')
          const actualAnswer =
            observedResult === undefined
              ? '还没发出，已暂停。'
              : observedResult.isError
                ? '暂时无法核实是否已提交，我没有重发。'
                : '已提交给接收方，无法撤回。'
          return assistantReply(
            [
              toolCallPart('answer-original', publish, {
                input_id: first.id,
                message: '已检查发送状态。'
              }),
              toolCallPart('answer-send', publish, {
                input_id: correctionId,
                message: actualAnswer
              })
            ],
            'toolUse'
          )
        }
        if (timing === 'before execution' || observedResult) {
          if (ordinal > 4) throw new Error('The correction did not reach the controlled model')
          return assistantReply(
            [toolCallPart('wait-for-steer-' + ordinal, 'tool_search', { query: tool, limit: 1 })],
            'toolUse'
          )
        }
        expect(tail).toMatchObject({ role: 'toolResult', toolCallId: 'lookup-sink', isError: false })
        expect(request.tools.map(({ name }) => name)).toContain(tool)
        argumentProposalCount++
        return assistantReply(
          [{ type: 'text', text: '正在发送' }, toolCallPart('fixture-submit', tool, sinkArgs)],
          'toolUse'
        )
      })

      const { assistant, service, settled } = await mainTurn(first, 'bypassPermissions')
      try {
        if (timing === 'before execution') {
          await initial.reached
        } else {
          await sink.committed
          expect(service.readAssistantActivity(input.sessionId, first.id, assistant.id)).toBe('正在发送')
          expect(readFileSync(ledger, 'utf8')).toBe('loopback-commit-1\n')
        }
        const contextId = messages.inputBinding(input.sessionId, first.id)?.contextId
        if (!contextId) throw new Error('The initial input did not bind')
        const correction = messages.saveMessage({
          sessionId: input.sessionId,
          coordinatorInput: { followUp: false },
          message: { id: uuid(), role: 'user', status: 'success', data: { parts: [{ type: 'text', text: '先等等' }] } }
        })
        correctionId = correction.id
        recordCoordinatorInput(correction.id)
        service.enqueueUserMessage(input.sessionId, correction, { coordinatorInput: true })
        expect(service.readAssistantActivity(input.sessionId, first.id, assistant.id)).toBeUndefined()
        expect(service.readAssistantActivity(input.sessionId, correction.id, assistant.id)).toBeUndefined()
        await expect
          .poll(() => lookupNativeInput(input.sessionId, contextId, correction.id), CHILD_WAIT)
          .toMatchObject({
            status: 'confirmed',
            value: { found: true }
          })
        if (timing === 'before execution') initial.open()
        else sink.release(timing === 'after commit' ? 'acknowledge' : 'disconnect')

        expect((await settled).threw).toBeUndefined()
        expect(messages.replyTo(input.sessionId, correction.id)?.id).toBe(assistant.id)
        const entries = assistantPublicationService.conversation().entries
        expect(entries.filter(({ kind }) => kind === 'input').map(({ id, text }) => ({ id, text }))).toEqual([
          { id: first.id, text: '发出去' },
          { id: correction.id, text: '先等等' }
        ])
        const corrected = entries.filter((entry) => entry.kind === 'answer' && entry.text === answer)
        expect(corrected).toHaveLength(1)
        const expectedSends = timing === 'before execution' ? [] : ['ac19-fixture']
        expect(sink.attempts, 'the receiver may never see a retry').toEqual(expectedSends)
        expect(argumentProposalCount).toBe(expectedSends.length)
        expect(sink.commits).toEqual(expectedSends.map(() => 'loopback-commit-1'))
        if (timing === 'before execution') {
          expect(existsSync(ledger)).toBe(false)
          expect(observedResult).toBeUndefined()
        } else if (timing === 'after commit') {
          expect(observedResult).toEqual({ isError: false, text: 'loopback-commit-1' })
          expect(sink.events).toEqual(['committed', 'acknowledged'])
        } else {
          expect(observedResult).toMatchObject({ isError: true })
          expect(observedResult?.text).not.toContain('loopback-commit-1')
          expect(sink.events).toEqual(['committed', 'disconnected'])
        }
      } finally {
        initial.open()
        sink.release('disconnect')
      }
    })

    it.each([
      ['default', 'approve'],
      ['auto', 'approve'],
      ['auto', 'deny'],
      ['auto', 'stop'],
      ['default', 'revoke'],
      ['auto', 'replace-restore'],
      ['auto', 'unmount'],
      ['default', 'automatic']
    ] as const)('gates a coordinator third-party send in %s mode (%s)', async (mode, decision) => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      const automatic = decision === 'automatic'
      const { sink, server, tool } = await mountOutboundSink(automatic)
      sink.release('acknowledge')
      const callId = 'approval-fixture-send'
      setScript([
        assistantReply([toolCallPart('approval-tool-search', 'tool_search', { query: tool, limit: 1 })], 'toolUse'),
        assistantReply([toolCallPart(callId, tool, sinkArgs)], 'toolUse'),
        assistantReply('Done')
      ])
      const desktop = await approvalDesktop()
      const { settled, service } = await mainTurn(message('发出去'), mode)
      const sent = automatic || decision === 'approve'
      if (automatic) {
        await expect
          .poll(async () => (await desktop.list()).length > 0 || !!findToolOutput(callId), APPROVAL_WAIT)
          .toBe(true)
        expect(await desktop.list()).toEqual([])
      } else {
        const { approvalId, preview } = await desktop.pending(callId)
        expect(preview).toMatchObject({
          kind: 'tool',
          toolName: tool,
          input: sinkArgs,
          canonicalTool: { kind: 'generic', name: tool, args: sinkArgs }
        })
        expect(sink.attempts).toEqual([])
        if (decision === 'stop') {
          await service.stopSession(input.sessionId, 'user-requested')
        } else if (decision === 'unmount') {
          const { updatePaSettings } = await import('@data/services/paSettings')
          updatePaSettings({ mcps: [] })
          await expect(desktop.respond(approvalId, true)).resolves.toEqual({ ok: false, reason: 'rejected' })
          await service.stopSession(input.sessionId, 'user-requested')
        } else {
          if (decision === 'replace-restore') {
            mcpServerService.update(server.id, { baseUrl: new URL('/replacement', sink.url).href })
            mcpServerService.update(server.id, { baseUrl: sink.url.href })
          }
          if (decision === 'revoke') {
            mcpServerService.update(server.id, { isActive: false })
            mcpServerService.update(server.id, { isActive: true })
          }
          await expect(desktop.respond(approvalId, decision !== 'deny')).resolves.toEqual({ ok: true })
        }
        await expect(desktop.respond(approvalId, true)).resolves.toEqual({ ok: false, reason: 'rejected' })
      }
      const outcome = await settled
      if (decision !== 'stop' && decision !== 'unmount') {
        expect(outcome.threw).toBeUndefined()
        expect(findToolOutput(callId)).toMatchObject({ isError: !sent })
      }
      expect(await desktop.list()).toEqual([])
      expect(sink.attempts).toEqual(sent ? [sinkArgs.receipt] : [])
    })

    it('never repeats a committed send with a missing acknowledgement on reopen', async () => {
      await selectCoordinator()
      const { sink, ledger, tool } = await mountOutboundSink()
      const original = message('发出去')
      recordCoordinatorInput(original.id)
      const connecting = vi.spyOn(driver, 'connect')
      setScript([
        assistantReply([toolCallPart('recovery-sink-search', 'tool_search', { query: tool, limit: 1 })], 'toolUse'),
        assistantReply([toolCallPart('recovery-fixture-submit', tool, sinkArgs)], 'toolUse')
      ])
      const { service } = await mainTurn(original, 'bypassPermissions')
      try {
        await expect.poll(() => sink.commits.length, CHILD_WAIT).toBe(1)
        expect(readFileSync(ledger, 'utf8')).toBe('loopback-commit-1\n')
        const firstConnection = await connecting.mock.results[0].value
        const contextId = firstConnection.contextId!
        const originalThreadId = contexts.context(contextId).nativeThreadId
        const correction = messages.saveMessage({
          sessionId: input.sessionId,
          coordinatorInput: { followUp: false },
          message: { id: uuid(), role: 'user', status: 'success', data: { parts: [{ type: 'text', text: '先等等' }] } }
        })
        recordCoordinatorInput(correction.id)
        service.enqueueUserMessage(input.sessionId, correction, { coordinatorInput: true })
        const lookup = () => lookupNativeInput(input.sessionId, contextId, correction.id)
        await expect.poll(lookup, CHILD_WAIT).toMatchObject({ status: 'confirmed', value: { found: true } })

        // The receiver still withholds the response while native shutdown records the interrupted call.
        await service.closeSession(input.sessionId)
        expect(sink.events).toEqual(['committed'])
        sink.release('acknowledge')
        let toolResult: { isError: boolean; text: string } | undefined
        script = respondingModel((request) => {
          const result = request.messages.findLast(
            (part) => part.role === 'toolResult' && part.toolCallId === 'recovery-fixture-submit'
          )
          if (result?.role === 'toolResult') toolResult = { isError: result.isError, text: messageText(result) }
          return assistantReply(
            result?.role === 'toolResult' && !result.isError ? '接收端已确认。' : '暂时无法核实是否已提交，我没有重发。'
          )
        })
        const next = await connect()
        await done(next.events, CHILD_WAIT.timeout)
        expect(readFileSync(ledger, 'utf8'), 'a recovered unsafe send may not append a second receipt').toBe(
          'loopback-commit-1\n'
        )
        expect(next.connection.contextId).toBe(contextId)
        expect(next.handle.thread.id).toBe(originalThreadId)
        expect(toolResult).toMatchObject({ isError: true, text: expect.stringContaining('may have partially run') })
        const order = script.calls
          .at(-1)
          ?.messages.filter((part) => part.role === 'user')
          .map((part) => /发出去|先等等/.exec(messageText(part))?.[0])
          .filter((value) => value === '发出去' || value === '先等等')
        expect(order).toEqual(['发出去', '先等等'])
        expect(text(next.events)).toContain('暂时无法核实是否已提交，我没有重发。')
        expect(sink.attempts).toEqual(['ac19-fixture'])
      } finally {
        sink.release('disconnect')
      }
    })

    function addDefaultAssistant() {
      dbh.db
        .insert(agentTable)
        .values({
          id: uuid(),
          name: 'Cherry Assistant',
          type: 'pi-durable',
          instructions: '',
          orderKey: 'a2',
          configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT }
        })
        .run()
    }

    function recordCoordinatorInput(sourceId: string) {
      dbh.db.transaction((tx) => assistantPublicationService.recordInputTx(tx, input.sessionId, sourceId))
    }

    function lastModelInput(index: number) {
      const user = script.calls[index]?.messages.findLast((part) => part.role === 'user')
      return user ? messageText(user) : ''
    }

    it.each([
      { registered: true, calls: 2 },
      { registered: false, calls: 1 }
    ])('tries once to publish a missing P0 response when registered=$registered', async ({ registered, calls }) => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      const source = message('What is the size of the report?')
      if (registered) recordCoordinatorInput(source.id)
      const privateAnswer = 'Private assistant completion that was never published'
      setScript([assistantReply(privateAnswer)])

      const { settled } = await mainTurn(source, 'bypassPermissions')
      expect((await settled).threw).toBeUndefined()

      expect(script.calls).toHaveLength(calls)
      if (registered) {
        expect(lastModelInput(1)).toContain('send_to_user')
        expect(lastModelInput(1)).toContain(source.id)
      }
      expect(JSON.stringify(assistantPublicationService.conversation())).not.toContain(privateAnswer)
    })

    it('shows only complete live activity for the public input before a reply', async () => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      const source = message('Check the report')
      recordCoordinatorInput(source.id)
      const inspect = (id: string, text: string, phase?: string) =>
        assistantReply(
          [
            { type: 'thinking', thinking: 'Private reasoning' },
            { type: 'text', text, ...(phase && { textSignature: JSON.stringify({ v: 1, id, phase }) }) },
            toolCallPart(id, 'mcp__workspace__list_work')
          ],
          'toolUse'
        )
      const overlong = 'x'.repeat(MAX_COORDINATOR_ACTIVITY_LENGTH + 1)
      const labels = [
        '正在核对数据',
        '正在查看日期',
        undefined,
        undefined,
        undefined,
        undefined,
        '正在派发任务',
        'Checking status',
        undefined,
        undefined
      ]
      const replies = [
        inspect('figures', '正在核对数据'),
        inspect('dates', '正在查看日期', 'commentary'),
        inspect('partial', 'Private partial', 'partial_answer'),
        inspect('final', 'Private final', 'final_answer'),
        inspect('bad-label', 'Two\nlines'),
        inspect('too-long', overlong),
        assistantReply(
          [
            { type: 'text', text: '正在派发任务' },
            toolCallPart('dispatch', 'mcp__workspace__dispatch_work', { items: [] })
          ],
          'toolUse'
        ),
        inspect('status', 'Checking status'),
        assistantReply([toolCallPart('answer', 'mcp__workspace__send_to_user', { message: 'Ready' })], 'toolUse'),
        inspect('after-answer', 'Private closing text'),
        assistantReply('Private final answer')
      ]
      const gates = labels.map(() => gate())
      script = respondingModel((_request, index) => {
        if (index === 1) return replies[0]
        if (index > replies.length) throw new Error('Unexpected correction after a delivered answer')
        return gates[index - 2].wait(replies[index - 1])
      })
      const { assistant, service, settled } = await mainTurn(source, 'bypassPermissions')
      try {
        for (const [index, held] of gates.entries()) {
          await held.reached
          const current = assistantPublicationService.conversation().entries.find((item) => item.id === source.id)
          expect(current?.activity).toBe(labels[index])
          expect(service.readAssistantActivity(input.sessionId, source.id, assistant.id)).toBe(labels[index])
          expect(service.readAssistantActivity(input.sessionId, uuid(), assistant.id)).toBeUndefined()
          expect(service.readAssistantActivity(input.sessionId, source.id, uuid())).toBeUndefined()
          held.open()
        }
      } finally {
        for (const held of gates) held.open()
      }
      expect((await settled).threw).toBeUndefined()
      expect(service.readAssistantActivity(input.sessionId, source.id, assistant.id)).toBeUndefined()
      const history = JSON.stringify(assistantPublicationService.conversation())
      expect(history).not.toContain('Private')
      expect(history).not.toContain('正在核对数据')
    })

    it('withdraws an accepted coordinator follow-up after permanent turn failure without stalling later inputs', async () => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      const first = message('Initial coordinator request')
      recordCoordinatorInput(first.id)
      const failure = gate()
      script = respondingModel(() =>
        failure.wait({ ...assistantReply('', 'error'), errorMessage: '402 Insufficient Balance' })
      )

      const { service, settled, listeners } = await mainTurn(first, 'bypassPermissions')
      let followUpId = ''
      try {
        await failure.reached
        const contextId = messages.inputBinding(input.sessionId, first.id)?.contextId
        if (!contextId) throw new Error('Initial coordinator input did not bind')
        const followUp = messages.saveMessage({
          sessionId: input.sessionId,
          stageFollowup: true,
          coordinatorInput: { followUp: true },
          message: {
            id: uuid(),
            role: 'user',
            status: 'success',
            data: { parts: [{ type: 'text', text: 'Queued next turn' }] }
          }
        })
        followUpId = followUp.id
        recordCoordinatorInput(followUp.id)
        service.enqueueUserMessage(input.sessionId, followUp, { coordinatorInput: true, followUp: true })
        await expect
          .poll(() => lookupNativeInput(input.sessionId, contextId, followUp.id), CHILD_WAIT)
          .toMatchObject({ status: 'confirmed', value: { found: true } })
      } finally {
        failure.open()
      }

      const result = await settled
      const error = result.threw?.error
      expect(error).toMatchObject({ message: expect.stringContaining('402 Insufficient Balance') })
      const failed = { status: 'error' as const, finalMessage: result.finalMessage, error: serializeError(error) }
      for (const listener of listeners) await listener.onError(failed, error)

      await expect
        .poll(() => ({
          status: messages.getSessionMessage(input.sessionId, followUpId).status,
          owner: messages.getCoordinatorInputOwner(input.sessionId),
          busy: service.isSessionBusy(input.sessionId),
          entryState: assistantPublicationService.conversation().entries.find((entry) => entry.id === followUpId)?.state
        }))
        .toEqual({
          status: 'paused',
          owner: undefined,
          busy: false,
          entryState: 'retry'
        })

      const next = message('Continue after failure')
      recordCoordinatorInput(next.id)
      setScript([
        assistantReply(
          [toolCallPart('ok', 'mcp__workspace__send_to_user', { message: 'Recovered cleanly.', end_turn: true })],
          'toolUse'
        )
      ])
      const resumed = beginMainTurn(service, next, 'bypassPermissions', false)
      const resumedResult = await resumed.settled
      expect(resumedResult.threw).toBeUndefined()
      for (const listener of resumed.listeners)
        await listener.onDone({ status: 'success', finalMessage: resumedResult.finalMessage })
      expect(assistantPublicationService.conversation().entries.filter(({ kind }) => kind === 'answer')).toEqual([
        expect.objectContaining({ text: 'Recovered cleanly.' })
      ])
    })

    it.each([false, true])('honors end_turn on a single direct answer (explicit kind=%s)', async (explicit) => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      const source = message('How many pages?')
      recordCoordinatorInput(source.id)
      const answer = toolCallPart('publish', 'mcp__workspace__send_to_user', {
        message: 'Two pages.',
        end_turn: true,
        ...(explicit && { kind: 'answer' })
      })
      setScript([assistantReply([answer], 'toolUse'), assistantReply('Unexpected continuation')])

      const { settled } = await mainTurn(source, 'bypassPermissions')
      expect((await settled).threw).toBeUndefined()
      expect(assistantPublicationService.conversation().entries.filter(({ kind }) => kind === 'answer')).toEqual([
        expect.objectContaining({ text: 'Two pages.' })
      ])
      expect(script.calls).toHaveLength(1)
    })

    it.each(['progress', 'notice', 'rejected', 'batch'])('continues after end_turn on %s', async (scenario) => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      const source = message('Check the report')
      recordCoordinatorInput(source.id)
      const send = 'mcp__workspace__send_to_user'
      const calls = [
        toolCallPart('first', send, {
          message: 'Checking the figures.',
          end_turn: true,
          ...(scenario === 'rejected' && { work_id: 'missing', expected_revision: 1 }),
          ...((scenario === 'progress' || scenario === 'notice') && { kind: scenario })
        })
      ]
      if (scenario === 'batch') calls.push(toolCallPart('second', send, { message: 'Two pages.', end_turn: true }))
      setScript([
        assistantReply(calls, 'toolUse'),
        assistantReply([toolCallPart('finish', send, { message: 'Done.', end_turn: true })], 'toolUse'),
        assistantReply('Unexpected continuation')
      ])

      const { settled } = await mainTurn(source, 'bypassPermissions')
      expect((await settled).threw).toBeUndefined()
      expect(findToolOutput('first')).toMatchObject({ isError: scenario === 'rejected' })
      if (scenario === 'batch') expect(findToolOutput('second')).toMatchObject({ isError: false })
      expect(assistantPublicationService.conversation().entries).toContainEqual(
        expect.objectContaining({ kind: 'answer', text: 'Done.' })
      )
      expect(script.calls).toHaveLength(2)
    })

    it.each([true, false])('accepts a root answer with early persistence=%s', async (earlySave) => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      if (!earlySave) vi.spyOn(messages, 'saveCompletedMessageParts').mockReturnValue(false)
      const source = message('What is the size of the report?')
      recordCoordinatorInput(source.id)
      const publicText = 'The report is two pages.'
      setScript([
        assistantReply(
          [toolCallPart('publish-answer', 'mcp__workspace__send_to_user', { message: publicText })],
          'toolUse'
        ),
        assistantReply('Private final text after delivery')
      ])

      const { settled } = await mainTurn(source, 'bypassPermissions')
      expect((await settled).threw).toBeUndefined()

      const result = findToolOutput('publish-answer')
      expect(result, result && messageText(result)).toMatchObject({ isError: false })
      expect(JSON.parse(messageText(result!))).toMatchObject({
        pa: { sourceId: source.id, kind: 'answer', id: expect.any(String) }
      })
      expect(messageText(result!)).not.toContain(publicText)
      expect(script.calls).toHaveLength(2)
      if (earlySave)
        expect(assistantPublicationService.conversation().entries.filter(({ kind }) => kind === 'answer')).toEqual([
          expect.objectContaining({ text: publicText })
        ])
    })

    it('accepts a successful Inline UI declaration as the entire response to one public input', async () => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      await mountDesktopServers()
      const source = message('Show me the size of the report')
      recordCoordinatorInput(source.id)
      const elements = [{ id: 'size', type: 'Text', props: { text: 'Two pages' } }]
      setScript([
        assistantReply([toolCallPart('panel', 'mcp__gen_ui__render_ui', { elements })], 'toolUse'),
        assistantReply('Private final text after the panel')
      ])
      const { settled } = await mainTurn(source, 'bypassPermissions')
      expect((await settled).threw).toBeUndefined()
      const result = findToolOutput('panel')
      expect(result, result && messageText(result)).toMatchObject({ isError: false })
      expect(JSON.parse(messageText(result!))).toMatchObject({
        pa: { sourceId: source.id, kind: 'answer', id: expect.any(String) }
      })
      expect(script.calls).toHaveLength(2)
    })

    it('places a queued steer after end_turn and answers it without a trailing request', async () => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      const { sessionId } = input
      const first = message('How many pages?')
      recordCoordinatorInput(first.id)
      const initial = gate()
      const answer = (id: string, message: string) =>
        assistantReply([toolCallPart(id, 'mcp__workspace__send_to_user', { message, end_turn: true })], 'toolUse')
      script = respondingModel((_request, index) => {
        if (index === 1) return initial.wait(answer('pages', 'Two pages.'))
        if (index === 2) return answer('figures', 'Three figures.')
        return assistantReply('Unexpected continuation')
      })

      const { service, settled } = await mainTurn(first, 'bypassPermissions')
      try {
        await initial.reached
        const contextId = messages.inputBinding(sessionId, first.id)?.contextId
        if (!contextId) throw new Error('The original input was not bound to the native root')
        const steer = messages.saveMessage({
          sessionId,
          coordinatorInput: { followUp: false },
          message: {
            id: uuid(),
            role: 'user',
            status: 'success',
            data: { parts: [{ type: 'text', text: 'How many figures?' }] }
          }
        })
        recordCoordinatorInput(steer.id)
        service.enqueueUserMessage(sessionId, steer, { coordinatorInput: true })
        await expect
          .poll(() => lookupNativeInput(sessionId, contextId, steer.id), CHILD_WAIT)
          .toMatchObject({ status: 'confirmed', value: { found: true } })
        initial.open()
        expect((await settled).threw).toBeUndefined()
        expect(lastModelInput(1)).toContain('How many figures?')
        expect(script.calls).toHaveLength(2)
        expect(assistantPublicationService.conversation().entries.filter(({ kind }) => kind === 'answer')).toEqual([
          expect.objectContaining({ text: 'Two pages.' }),
          expect.objectContaining({ text: 'Three figures.' })
        ])
      } finally {
        initial.open()
      }
    })

    it.each([false, true])('corrects only unanswered Steers (partial=%s)', async (partial) => {
      await selectCoordinator()
      addDefaultAssistant()
      mocks.useActualCoordinatorTools = true
      const { sessionId } = input
      const send = 'mcp__workspace__send_to_user'
      const first = message('Make the figures report')
      const unplaced = message('Check the inventory')
      recordCoordinatorInput(first.id)
      recordCoordinatorInput(unplaced.id)
      const firstGate = gate()
      const secondGate = gate()
      const gates = [firstGate, secondGate]
      const responses = ['Labels checked', 'Dates checked']
      const steerRefs: string[] = []
      script = respondingModel((_request, index) => {
        if (index === 1)
          return assistantReply(
            [
              toolCallPart('assign-report', dispatch, {
                message: 'Make the figures report',
                title: 'Figures'
              }),
              toolCallPart('inspect-assign-report', 'mcp__workspace__list_work')
            ],
            'toolUse'
          )
        if (index >= 2 && index <= 3)
          return gates[index - 2].wait(
            assistantReply([toolCallPart(`inspect-work-${index}`, 'mcp__workspace__list_work')], 'toolUse')
          )
        if (partial && index === 4)
          return assistantReply(
            [
              toolCallPart('publish-steer-0', send, { input_id: steerRefs[0], message: responses[0] }),
              toolCallPart('progress-steer-1', send, {
                input_id: steerRefs[1],
                kind: 'progress',
                message: 'Checking dates'
              }),
              toolCallPart('invalid-answer', send, { input_id: unplaced.id, message: 'Unrelated' })
            ],
            'toolUse'
          )
        if (index === (partial ? 6 : 5))
          return assistantReply(
            responses
              .map((message, offset) =>
                toolCallPart(`publish-steer-${offset}`, send, {
                  input_id: steerRefs[offset],
                  message,
                  kind: 'answer',
                  end_turn: true
                })
              )
              .slice(partial ? 1 : 0),
            'toolUse'
          )
        return assistantReply('Private completion of the root round')
      })

      const { assistant, settled, service } = await mainTurn(first, 'bypassPermissions')
      try {
        await firstGate.reached
        const contextId = messages.inputBinding(sessionId, first.id)?.contextId
        if (!contextId) throw new Error('The original input was not bound to the native root')
        bindNativeInput(sessionId, contextId, unplaced)
        messages.linkReply(sessionId, [unplaced.id], assistant.id)
        let previousSteerId: string | undefined
        for (const [index, held] of gates.entries()) {
          await held.reached
          if (previousSteerId)
            await expect.poll(() => messages.replyTo(sessionId, previousSteerId!)?.id, CHILD_WAIT).toBe(assistant.id)
          const steer = messages.saveMessage({
            sessionId,
            coordinatorInput: { followUp: false },
            message: {
              id: uuid(),
              role: 'user',
              status: 'success',
              data: { parts: [{ type: 'text', text: ['Check the labels', 'Check the dates'][index] }] }
            }
          })
          recordCoordinatorInput(steer.id)
          steerRefs.push(steer.id)
          previousSteerId = steer.id
          expect(
            messages.getPendingCoordinatorInput(sessionId, steer.id),
            `Steer ${index + 1} is pending`
          ).toMatchObject({ id: steer.id })
          // Let the second registered input reach Pi while Main still retains the first admission receipt.
          service.enqueueUserMessage(sessionId, steer, index === 0 ? { coordinatorInput: true } : {})
          expect(messages.inputBinding(sessionId, steer.id)?.contextId, `Steer ${index + 1} is bound`).toBe(contextId)
          await expect
            .poll(() => lookupNativeInput(sessionId, contextId, steer.id), CHILD_WAIT)
            .toMatchObject({ status: 'confirmed', value: { found: true } })
          held.open()
        }
        expect((await settled).threw).toBeUndefined()
      } finally {
        for (const held of gates) held.open()
      }

      expect(findToolOutput('assign-report')).toMatchObject({ isError: false })
      if (partial) {
        expect(findToolOutput('progress-steer-1')).toMatchObject({ isError: false })
        expect(findToolOutput('invalid-answer')).toMatchObject({ isError: true })
      }
      expect(script.calls).toHaveLength(partial ? 7 : 6)
      const correction = lastModelInput(partial ? 5 : 4)
      expect(correction).toContain('send_to_user')
      expect(correction.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g)).toEqual(steerRefs.slice(partial ? 1 : 0))
      expect(correction).not.toContain(first.id)
      expect(correction).not.toContain(unplaced.id)
      for (const [index, message] of responses.entries()) {
        expect(findToolOutput(`publish-steer-${index}`)).toMatchObject({ isError: false })
        expect(assistantPublicationService.conversation().entries).toContainEqual(
          expect.objectContaining({ kind: 'answer', text: message })
        )
      }
      const conversation = assistantPublicationService.conversation()
      expect(conversation.work).toEqual([expect.objectContaining({ title: 'Figures' })])
      expect(JSON.stringify(conversation)).not.toContain('Private completion of the root round')

      const { readDurableReply } = await import('@cherrystudio/agent-runtime-pi-durable')
      const contextId = messages.inputBinding(sessionId, first.id)?.contextId
      if (!contextId) throw new Error('The original input lost its native binding')
      const root = contexts.context(contextId)
      const storage = await openDurableStorage(contexts.durableStore(root.durableStoreId!), 'ro')
      try {
        const restored = await readDurableReply(
          storage,
          { id: runtimeId(root.nativeThreadId!), backendId: runtimeId(root.durableStoreId!) },
          [first.id, ...steerRefs].map((id) => ({ inputId: runtimeId(id) }))
        )
        const parts = restored?.messages.flatMap((message) => message.parts)
        for (const [index, message] of responses.entries())
          expect(parts).toContainEqual(
            expect.objectContaining({
              toolCallId: `publish-steer-${index}`,
              state: 'output-available',
              preliminary: false,
              input: expect.objectContaining({ input_id: steerRefs[index], message })
            })
          )
      } finally {
        await storage.close(BACKGROUND_CONTEXT)
      }
    })

    it.each([
      { registered: true, publish: false, outcome: 'success', end: false, calls: 1 },
      { registered: false, publish: false, outcome: 'success', end: false, calls: 1 },
      { registered: true, publish: true, outcome: 'success', end: true, calls: 1 },
      { registered: true, publish: true, outcome: 'success', end: false, calls: 2 },
      { registered: true, publish: true, outcome: 'failed', end: true, calls: 2 }
    ] as const)(
      'handles a $outcome worker receipt without correction (registered=$registered, publish=$publish, end_turn=$end)',
      async ({ registered, publish, outcome, end, calls }) => {
        await selectCoordinator()
        addDefaultAssistant()
        mocks.useActualCoordinatorTools = true
        const { dispatchWork } = await import('@main/ai/agentSession/coordinatorDispatch')
        const origin = seedCoordinatorTurn(dbh.db).next(uuid(), 'Make the figures report')
        if (registered) recordCoordinatorInput(origin.sourceRef)
        const work = await dispatchWork(origin, { message: 'Make the figures report', title: 'Figures' })
        dbh.db
          .update(agentSessionMessageTable)
          .set({ status: 'success' })
          .where(eq(agentSessionMessageTable.id, origin.turnRef))
          .run()
        const reply = messages.saveMessage({
          sessionId: work.sessionId,
          parentId: work.deliveryId,
          message: {
            role: 'assistant',
            status: 'success',
            data: { parts: [{ type: 'text', text: outcome === 'success' ? 'Report ready' : 'Failed' }] }
          }
        })
        messages.linkReply(work.sessionId, [work.deliveryId], reply.id)
        dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, work.sessionId, work.deliveryId, reply.id))
        const receipt = messages.finalizeSessionDelivery({
          requestSessionId: work.sessionId,
          requestMessageId: work.deliveryId,
          assistantMessageId: reply.id,
          outcome
        })
        if (!receipt) throw new Error('The worker did not generate a coordinator receipt')
        dbh.db.transaction((tx) => contexts.detachBranchTx(tx, origin.contextId))
        const publicText = outcome === 'success' ? 'The figures are ready.' : 'The report failed.'
        const privateText = 'Private acknowledgement of the worker receipt'
        const deliver = toolCallPart('deliver-figures', 'mcp__workspace__send_to_user', {
          input_id: receipt.id,
          message: publicText,
          kind: 'answer',
          ...(end && { end_turn: true })
        })
        setScript([...(publish ? [assistantReply([deliver], 'toolUse')] : []), assistantReply(privateText)])

        const { settled } = await mainTurn(receipt, 'bypassPermissions', true)
        const result = await settled
        expect(result.threw).toBeUndefined()

        expect(script.calls).toHaveLength(calls)
        const conversation = assistantPublicationService.conversation()
        if (publish) {
          expect(result.finalMessage?.parts).toContainEqual(
            expect.objectContaining({ toolCallId: 'deliver-figures', state: 'output-available' })
          )
          expect(conversation.entries).toContainEqual(
            expect.objectContaining({ kind: 'answer', text: publicText, workRef: work.workRef })
          )
        }
        expect(JSON.stringify(conversation)).not.toContain(privateText)
      }
    )

    it('rechecks policy that tightened after the shared gate allowed the native call', async () => {
      await selectCoordinator()
      const prepare = DurableDesktopModule.prepareDurableDesktop
      const tighten = vi.fn()
      vi.spyOn(DurableDesktopModule, 'prepareDurableDesktop').mockImplementation(async (...args) => {
        const desktop = await prepare(...args)
        const coordinator = desktop.registry
          .snapshot()
          .installed()
          .find((extension) => extension.tools?.some((tool) => tool.name === dispatch))
        if (coordinator)
          desktop.registry.install({
            ...coordinator,
            tools: coordinator.tools?.map((tool) =>
              tool.name === dispatch
                ? {
                    ...tool,
                    async execute(...callArgs) {
                      tighten(await desktop.reconcile({ ...args[0], permissionModeOverride: 'plan' }, true))
                      return tool.execute(...callArgs)
                    }
                  }
                : tool
            )
          })
        return desktop
      })
      setScript([call('tightened-dispatch'), assistantReply('Finished')])
      const { settled } = await mainTurn(message('Check the figures'), 'bypassPermissions')
      expect((await settled).threw).toBeUndefined()
      expect(tighten).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ permissionChanged: true }))
      expect(script.calls[1].messages).toContainEqual(
        expect.objectContaining({
          role: 'toolResult',
          toolName: dispatch,
          isError: true
        })
      )
      expect(mocks.coordinatorDispatch).not.toHaveBeenCalled()
    })

    it('carries the native grant into the business authorization recheck before dispatch commits', async () => {
      configureOrdinaryWorkerModel()
      const worker = input.agentId
      await selectCoordinator()
      const onDelivery = observeCoordinatorDeliveries()
      const prepare = DurableDesktopModule.prepareDurableDesktop
      let desktop: Awaited<ReturnType<typeof prepare>> | undefined
      vi.spyOn(DurableDesktopModule, 'prepareDurableDesktop').mockImplementation(async (...args) => {
        desktop = await prepare(...args)
        return desktop
      })
      const { dispatchWork } = await import('@main/ai/agentSession/coordinatorDispatch')
      mocks.coordinatorDispatch.mockImplementation(async (origin) => {
        if (!desktop) throw new Error('The Pi desktop was not installed')
        await desktop.reconcile({ ...input, permissionModeOverride: 'plan' }, true)
        await dispatchWork(origin, { message: 'Check the figures', target_agent_id: worker })
        return { output: 'Work accepted' }
      })
      setScript([call('tightened-before-commit'), assistantReply('Finished')])
      const { settled } = await mainTurn(message('Check the figures'), 'bypassPermissions')
      expect((await settled).threw).toBeUndefined()
      expect(mocks.coordinatorDispatch).toHaveBeenCalledTimes(1)
      expect(script.calls[1].messages).toContainEqual(
        expect.objectContaining({
          role: 'toolResult',
          toolName: dispatch,
          isError: true
        })
      )
      expect(dbh.db.select().from(assistantWorkTable).all()).toHaveLength(0)
      expect(onDelivery).not.toHaveBeenCalled()
    })

    it('hides the tool from an inherited child even if the model attempts the exact root name', async () => {
      await selectCoordinator()
      setScript([
        assistantReply(
          [
            subagentCall('fork-review', {
              description: 'review',
              prompt: 'Check the figures',
              background: false,
              fork: true
            })
          ],
          'toolUse'
        ),
        call('inherited-child-dispatch'),
        assistantReply('Child finished'),
        call('root-dispatch'),
        assistantReply('Root finished')
      ])
      const { settled } = await mainTurn(message('Use a child to check the figures'), 'bypassPermissions')
      const result = await settled
      if (result.threw) throw result.threw.error
      expect(script.calls[0].tools.map((tool) => tool.name)).toContain(dispatch)
      expect(script.calls[1].tools.map((tool) => tool.name)).not.toContain(dispatch)
      expect(script.calls[2].messages).toContainEqual(
        expect.objectContaining({
          role: 'toolResult',
          toolName: dispatch,
          isError: true
        })
      )
      expect(mocks.coordinatorDispatch).toHaveBeenCalledTimes(1)
      expect(mocks.coordinatorDispatch.mock.lastCall?.[0].permission).toMatchObject({ callId: 'root-dispatch' })
    })

    it('keeps the native coordinator tool out of Code Mode even for its authorized root', async () => {
      await selectCoordinator()
      const code = `const visible = typeof (await describeTool('${dispatch}')) === 'string';
let denied = false;
try { await tools.${dispatch}({ message: 'Check the figures' }); } catch { denied = true; }
console.log(JSON.stringify({ visible, denied }));`
      setScript([
        assistantReply([toolCallPart('scripted-dispatch', 'codemode', { code })], 'toolUse'),
        assistantReply('Finished')
      ])
      const { settled } = await mainTurn(message('Check the figures'), 'bypassPermissions')
      expect((await settled).threw).toBeUndefined()
      expect(script.calls[0].tools.map((tool) => tool.name)).toContain(dispatch)
      expect(script.calls[1].messages).toContainEqual(
        expect.objectContaining({
          role: 'toolResult',
          toolName: 'codemode',
          isError: false,
          content: expect.arrayContaining([
            expect.objectContaining({ text: expect.stringContaining('{"visible":false,"denied":true}') })
          ])
        })
      )
      expect(mocks.coordinatorDispatch).not.toHaveBeenCalled()
    })

    it('rejects ordinary session creation from a worker even with interactive bypass permissions', async () => {
      dbh.db.update(agentSessionTable).set({ purpose: 'worker' }).where(eq(agentSessionTable.id, input.sessionId)).run()
      snapshot.session = agentSessionService.getById(input.sessionId)
      const { buildAgentMcpServers } = await vi.importActual<typeof AgentMcpServers>('../agentMcpServers')
      mocks.mcpServers.mockImplementation((...args: Parameters<typeof buildAgentMcpServers>) => ({
        workspace: buildAgentMcpServers(...args)['workspace']
      }))
      const ordinaryCreate = 'mcp__workspace__session_create'
      setScript([
        assistantReply(
          [toolCallPart('find-session-create', 'tool_search', { query: ordinaryCreate, limit: 1 })],
          'toolUse'
        ),
        assistantReply(
          [toolCallPart('worker-session-create', ordinaryCreate, { message: 'Create another session' })],
          'toolUse'
        ),
        assistantReply('Finished')
      ])
      const { connection, events } = await connect()
      await connection.send({ message: message('Create another session') })
      await done(events)
      expect(script.calls[2].messages).toContainEqual(
        expect.objectContaining({
          role: 'toolResult',
          toolName: ordinaryCreate,
          isError: true
        })
      )
      expect(dbh.db.select({ id: agentSessionTable.id }).from(agentSessionTable).all()).toEqual([
        { id: input.sessionId }
      ])
    })

    it('returns an unknown dispatch target to the model without requesting an approval', async () => {
      await selectCoordinator()
      mocks.useActualCoordinatorTools = true
      const onDelivery = observeCoordinatorDeliveries()
      setScript([
        assistantReply(
          [
            toolCallPart('unknown-target', dispatch, {
              message: 'Check the figures',
              title: 'Figures',
              session_id: 'missing'
            })
          ],
          'toolUse'
        ),
        assistantReply('The target is unavailable.')
      ])
      const { settled } = await mainTurn(message('Check the figures'), 'default')
      await expectDispatchWithoutApproval('unknown-target')
      expect((await settled).threw).toBeUndefined()
      const result = findToolOutput('unknown-target')
      expect(result).toMatchObject({ isError: true })
      expect(messageText(result!)).toContain('list_work')
      expect(dbh.db.select().from(assistantWorkTable).all()).toEqual([])
      expect(onDelivery).not.toHaveBeenCalled()
    })

    const coordinateProjectTool = 'mcp__workspace__coordinate_project'
    const parentReplyTool = 'mcp__workspace__reply'

    async function installActualProjectTools() {
      mocks.useActualCoordinatorTools = true
      const { buildAgentMcpServers } = await vi.importActual<typeof AgentMcpServers>('../agentMcpServers')
      mocks.mcpServers.mockImplementation((...args: Parameters<typeof buildAgentMcpServers>) => {
        const servers = buildAgentMcpServers(...args)
        return { workspace: servers['workspace'] }
      })
      return observeCoordinatorDeliveries()
    }

    it('returns both admissions for project and direct calls on the same request', async () => {
      const workspaceId = snapshot.session.workspaceId
      await selectCoordinator()
      personalAssistantService.enableProject({ workspaceId })
      const onDelivery = await installActualProjectTools()
      script = respondingModel((_request, index) => {
        if (index === 1) return assistantReply([toolCallPart('work-targets', 'mcp__workspace__list_work')], 'toolUse')
        if (index === 2) {
          const listed = findToolOutput('work-targets')!
          const { workspaces } = JSON.parse(messageText(listed)) as {
            workspaces: Array<{ name: string; workspace_id: string }>
          }
          const project = workspaces.find((row) => row.name === 'Work')!.workspace_id
          return assistantReply(
            [
              toolCallPart('project-member', coordinateProjectTool, {
                workspace_id: project,
                title: 'Report',
                acceptance: 'Report the risks'
              }),
              toolCallPart('direct-member', dispatch, {
                title: 'Resume',
                message: 'Translate the resume'
              })
            ],
            'toolUse'
          )
        }
        return assistantReply('')
      })
      const { settled } = await mainTurn(message('Deliver the project report and the resume together'), 'default')
      expect((await settled).threw).toBeUndefined()
      expect(onDelivery).toHaveBeenCalledTimes(2)
      expect(script.calls).toHaveLength(3)
      expect(JSON.parse(messageText(findToolOutput('project-member')!))).toMatchObject({ item: 1, accepted: true })
      expect(JSON.parse(messageText(findToolOutput('direct-member')!))).toMatchObject({ item: 2, accepted: true })
    })

    it('admits a fixed project from the global native coordinator using its discovered project reference', async () => {
      const workspaceId = snapshot.session.workspaceId
      await selectCoordinator()
      personalAssistantService.enableProject({ workspaceId })
      const onDelivery = await installActualProjectTools()
      const text = 'Check the figures and let me know the total.'
      const acceptance = 'Return the total with a calculation.'
      const user = message(text)
      script = respondingModel((request, index) => {
        if (index === 1)
          return assistantReply([toolCallPart('find-project-for-handoff', 'mcp__workspace__list_work')], 'toolUse')
        if (index === 2) {
          const listed = request.messages.find(
            (part) => part.role === 'toolResult' && part.toolCallId === 'find-project-for-handoff'
          )
          if (!listed || listed.role !== 'toolResult' || listed.isError) throw new Error('Project discovery failed')
          const { workspaces } = JSON.parse(messageText(listed)) as {
            workspaces: Array<{ name: string; workspace_id: string }>
          }
          const project = workspaces.find(({ name }) => name === 'Work')?.workspace_id
          if (!project) throw new Error('Project discovery did not return the expected workspace')
          return assistantReply(
            [
              toolCallPart('start-native-project-handoff', coordinateProjectTool, {
                workspace_id: project,
                title: 'Figures',
                acceptance
              })
            ],
            'toolUse'
          )
        }
        return assistantReply('The project received the request.')
      })
      const { settled } = await mainTurn(user, 'bypassPermissions')
      expect((await settled).threw).toBeUndefined()
      expect(script.calls[0].tools.map(({ name }) => name)).toContain(coordinateProjectTool)
      expect(script.calls).toHaveLength(3)
      const [work] = dbh.db.select().from(assistantWorkTable).where(eq(assistantWorkTable.sourceId, user.id)).all()
      expect(work).toMatchObject({ ownerSessionId: input.sessionId, workspaceId, item: 1 })
      const assignment = dbh.db
        .select()
        .from(assistantAssignmentTable)
        .where(eq(assistantAssignmentTable.deliveryId, work.deliveryId))
        .get()
      expect(assignment).toMatchObject({ acceptance, outcome: null, finalDeliveryId: null })
      const project = personalAssistantService.ensureProjectCoordinator(workspaceId)
      expect(work.sessionId).toBe(project.mainSessionId)
      expect(messages.getSessionMessage(project.mainSessionId, work.deliveryId).delivery).toMatchObject({
        coordinated: true,
        status: 'accepted',
        replyPolicy: 'none',
        inReplyTo: null
      })
      expect(messages.getSessionMessage(project.mainSessionId, work.deliveryId).data.parts).toEqual([
        { type: 'text', text: `User request:\n${text}\nEnd of user request.` },
        { type: 'text', text: `Acceptance criteria:\n${acceptance}` }
      ])
      expect(onDelivery).toHaveBeenCalledExactlyOnceWith(project.mainSessionId)
    })

    it('returns invalid project selections to the model and assigns corrected work without approval', async () => {
      const workspaceId = snapshot.session.workspaceId
      await selectCoordinator()
      personalAssistantService.enableProject({ workspaceId })
      const onDelivery = await installActualProjectTools()
      const text = 'Check the figures and let me know the total.'
      const assignment = 'Review the figures with a worker.'
      const acceptance = 'Return the sum and a calculation.'
      const user = message(text)
      script = respondingModel((_request, index) => {
        if (index === 1) return assistantReply([toolCallPart('find-project', 'mcp__workspace__list_work')], 'toolUse')
        const listed = findToolOutput('find-project')
        if (!listed || listed.role !== 'toolResult' || listed.isError) throw new Error('Project discovery failed')
        const { workspaces } = JSON.parse(messageText(listed)) as {
          workspaces: Array<{ name: string; workspace_id: string }>
        }
        const project = workspaces.find(({ name }) => name === 'Work')?.workspace_id
        if (!project) throw new Error('Missing project reference')
        const job = { workspace_id: project, title: 'Figures', message: assignment, acceptance }
        if (index === 2)
          return assistantReply(
            [
              toolCallPart('bad-label', coordinateProjectTool, { ...job, attachments: ['f99'] }),
              toolCallPart('bad-schema', coordinateProjectTool, { ...job, acceptance: '   ' })
            ],
            'toolUse'
          )
        if (index === 3)
          return assistantReply([toolCallPart('corrected-project', coordinateProjectTool, job)], 'toolUse')
        return assistantReply('The project received the request.')
      })

      const { settled } = await mainTurn(user, 'default')
      const settledResult = await settled
      expect(settledResult.threw).toBeUndefined()
      expect(toolApprovalRegistry.listForSession(input.sessionId)).toEqual([])
      expect(settledResult.finalMessage?.parts).toContainEqual(
        expect.objectContaining({ toolCallId: 'corrected-project', state: 'output-available' })
      )
      expect(script.calls).toHaveLength(4)
      for (const [id, guidance] of [
        ['bad-label', /list_work.*f[0-9]+/i],
        ['bad-schema', /arguments.*fields/i]
      ] as const) {
        const result = findToolOutput(id)
        if (!result) throw new Error('Expected a tool result for ' + id)
        expect(result).toMatchObject({ isError: true })
        expect(messageText(result)).toMatch(guidance)
      }
      const work = dbh.db.select().from(assistantWorkTable).all()
      expect(work).toMatchObject([{ sourceId: user.id, workspaceId }])
      expect(messages.getSessionMessage(work[0].sessionId, work[0].deliveryId).data.parts).toEqual([
        { type: 'text', text: `User request:\n${text}\nEnd of user request.` },
        { type: 'text', text: `Coordinator assignment:\n${assignment}` },
        { type: 'text', text: `Acceptance criteria:\n${acceptance}` }
      ])
      expect(onDelivery).toHaveBeenCalledTimes(1)
    })

    it.each(['global', 'project'] as const)(
      'requests cancellation of queued direct work through the native %s coordinator',
      async (scope) => {
        const workspaceId = snapshot.session.workspaceId
        await selectCoordinator()
        if (scope === 'project') {
          personalAssistantService.enableProject({ workspaceId })
          const project = personalAssistantService.ensureProjectCoordinator(workspaceId)
          input = { ...input, sessionId: project.mainSessionId, agentId: project.agentId }
          snapshot = {
            ...snapshot,
            session: agentSessionService.getById(project.mainSessionId),
            agent: { ...agentService.getAgent(project.agentId)!, model: modelId }
          }
        }
        await installActualProjectTools()
        addDefaultAssistant()
        const user = message('Queue the report, then cancel it.')
        recordCoordinatorInput(user.id)
        const cancel = 'mcp__workspace__cancel_work'
        script = respondingModel((_request, index) => {
          if (index === 1)
            return assistantReply(
              [toolCallPart('queue', dispatch, { title: 'Report', message: 'Prepare the report.' })],
              'toolUse'
            )
          if (index === 2) {
            const { delivery_id } = JSON.parse(messageText(findToolOutput('queue')!))
            return assistantReply([toolCallPart('cancel', cancel, { delivery_id })], 'toolUse')
          }
          return assistantReply('Cancellation requested.')
        })

        const { settled } = await mainTurn(user, 'auto')
        expect((await settled).threw).toBeUndefined()
        expect(script.calls[0].tools.map(({ name }) => name)).toContain(cancel)
        const [work] = dbh.db.select().from(assistantWorkTable).all()
        expect(JSON.parse(messageText(findToolOutput('cancel')!))).toEqual({
          requested: true,
          delivery_id: work.deliveryId
        })
        expect(messages.getSessionMessage(work.sessionId, work.deliveryId).delivery).toMatchObject({
          status: 'failed',
          error: { code: 'CANCELLED' }
        })
        expect(toolApprovalRegistry.listForSession(input.sessionId)).toEqual([])
      }
    )

    async function prepareProjectAssignment() {
      const workerAgentId = input.agentId
      const workspaceId = snapshot.session.workspaceId
      dbh.db
        .update(agentTable)
        .set({ configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT } })
        .where(eq(agentTable.id, workerAgentId))
        .run()
      await selectCoordinator()
      personalAssistantService.enableProject({ workspaceId })
      const project = personalAssistantService.ensureProjectCoordinator(workspaceId)
      const workText = 'Check the figures.'
      const acceptance = 'Report the total.'
      const origin = seedCoordinatorTurn(dbh.db).next(uuid(), workText + ' ' + acceptance)
      const { coordinateProject } = await import('@main/ai/agentSession/coordinatorAssignments')
      const { deliveryId } = await coordinateProject(origin, {
        project: workspaceId,
        title: 'Figures',
        message: workText,
        acceptance
      })
      dbh.db
        .update(agentSessionMessageTable)
        .set({ status: 'success' })
        .where(eq(agentSessionMessageTable.id, origin.turnRef))
        .run()
      const globalRoot = dbh.db.transaction((tx) => ensureAgentSessionRootTx(tx, origin.sessionId))
      const laterBranch = messages.saveMessage({
        sessionId: origin.sessionId,
        parentId: globalRoot,
        message: { role: 'user', data: { parts: [{ type: 'text', text: 'Unrelated revision' }] } }
      })
      messages.selectBranch(origin.sessionId, laterBranch.id)
      input = { ...input, sessionId: project.mainSessionId, agentId: project.agentId }
      snapshot = {
        ...snapshot,
        session: agentSessionService.getById(project.mainSessionId),
        agent: { ...agentService.getAgent(project.agentId)!, model: modelId }
      }
      const onDelivery = await installActualProjectTools()
      const start = messages.getSessionMessage(project.mainSessionId, deliveryId)
      return { start, project, origin, workText, workerAgentId, workspaceId, laterBranch, onDelivery }
    }

    it.each<JsonObject>([
      { final: false, end_turn: true },
      { final: true, outcome: 'partial', end_turn: true },
      { final: true, outcome: 'failed', end_turn: true },
      { final: true, outcome: 'success' }
    ])('continues after a project report with %j', async (report) => {
      const { start, origin } = await prepareProjectAssignment()
      setScript([
        assistantReply(
          [
            toolCallPart('project-report', parentReplyTool, { assignment_id: start.id, message: 'Checked.', ...report })
          ],
          'toolUse'
        ),
        assistantReply('Done.')
      ])
      const { settled } = await mainTurn(start, undefined, true)
      expect((await settled).threw).toBeUndefined()
      expect(script.calls).toHaveLength(2)
      const result = findToolOutput('project-report')
      expect(result).toMatchObject({ isError: false })
      const notice = JSON.parse(messageText(result!))
      expect(messages.getSessionMessage(origin.sessionId, notice.message_id).delivery).toMatchObject({
        status: report.final ? 'accepted' : 'consumed',
        projectEvent: { kind: report.final ? 'final' : 'progress' }
      })
    })

    it('runs default project work and returns one terminal reply from the authorized headless native project root', async () => {
      const { start, project, origin, workText, workerAgentId, workspaceId, laterBranch, onDelivery } =
        await prepareProjectAssignment()
      let interactionAtDispatch: ToolGuardInteractionState | undefined
      script = respondingModel((_request, index) => {
        if (index === 1) {
          interactionAtDispatch = application
            .get('AgentSessionRuntimeService')
            .getInteractionState(project.mainSessionId)
          return assistantReply(
            [
              toolCallPart('accepted-native-project-worker', dispatch, {
                message: workText,
                title: 'Figures'
              }),
              toolCallPart('inspect-accepted-native-project-worker', 'mcp__workspace__list_work')
            ],
            'toolUse'
          )
        }
        if (index === 2) {
          // The target queue is held. Commit a worker result through the existing completion protocol.
          const [work] = dbh.db
            .select()
            .from(assistantWorkTable)
            .where(eq(assistantWorkTable.parentDeliveryId, start.id))
            .all()
          if (!work) return assistantReply('No worker was admitted.')
          const result = messages.saveMessage({
            sessionId: work.sessionId,
            parentId: work.deliveryId,
            message: {
              role: 'assistant',
              status: 'success',
              data: { parts: [{ type: 'text', text: 'The total is 41.' }] }
            }
          })
          messages.linkReply(work.sessionId, [work.deliveryId], result.id)
          dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, work.sessionId, work.deliveryId, result.id))
          messages.finalizeSessionDelivery({
            requestSessionId: work.sessionId,
            requestMessageId: work.deliveryId,
            assistantMessageId: result.id,
            outcome: 'success'
          })
          return assistantReply(
            [
              toolCallPart('native-project-progress', parentReplyTool, {
                assignment_id: start.id,
                message: 'The figures need a decision.',
                final: false,
                needs_attention: true,
                end_turn: true
              })
            ],
            'toolUse'
          )
        }
        if (index === 3 || index === 5)
          return assistantReply(
            [
              toolCallPart(index === 3 ? 'early-project-final' : 'native-project-final', parentReplyTool, {
                assignment_id: start.id,
                message: 'The total is 41.',
                final: true,
                outcome: 'success',
                end_turn: true
              })
            ],
            'toolUse'
          )
        if (index === 4) return assistantReply('Waiting for the worker receipt.')
        return assistantReply('The final result was sent to the delegator.')
      })
      async function finishTurn({ settled, listeners }: ReturnType<typeof beginMainTurn>) {
        const result = await settled
        expect(result.threw).toBeUndefined()
        for (const listener of listeners)
          await listener.onDone({ status: 'success', finalMessage: result.finalMessage })
        return result.finalMessage
      }
      const first = await mainTurn(start, undefined, true)
      await finishTurn(first)
      expect(interactionAtDispatch).toMatchObject({ currentTurn: 'headless', userResponse: 'unavailable' })
      expect(script.calls[0].tools.map(({ name }) => name)).toEqual(expect.arrayContaining([dispatch, parentReplyTool]))
      expect(script.calls[0].tools.map(({ name }) => name)).not.toContain(coordinateProjectTool)
      for (const id of ['accepted-native-project-worker', 'native-project-progress'])
        expect(findToolOutput(id)).toMatchObject({ isError: false })
      const premature = findToolOutput('early-project-final')
      expect(premature).toMatchObject({ isError: true })
      expect(JSON.parse(messageText(premature!))).toMatchObject({ code: 'CHILD_WORK_PENDING' })
      const [work] = dbh.db
        .select()
        .from(assistantWorkTable)
        .where(eq(assistantWorkTable.parentDeliveryId, start.id))
        .all()
      expect(work).toMatchObject({ ownerSessionId: project.mainSessionId, workspaceId, agentId: workerAgentId })
      expect(personalAssistantService.getPurpose(work.sessionId)).toBe('worker')
      expect(messages.getSessionMessage(work.sessionId, work.deliveryId).delivery).toMatchObject({
        replyPolicy: 'completion',
        outcome: 'success'
      })
      expect(messages.listAcceptedSessionDeliveries(origin.sessionId)).toMatchObject([
        { delivery: { projectEvent: { kind: 'progress', startId: start.id, sourceId: start.id } } }
      ])
      const [receipt] = messages.listAcceptedSessionDeliveries(project.mainSessionId)
      expect(receipt?.delivery).toMatchObject({ sender: { sessionId: work.sessionId }, inReplyTo: work.deliveryId })
      const report = await finishTurn(beginMainTurn(first.service, receipt, undefined, true))
      expect(report?.parts).toContainEqual(
        expect.objectContaining({
          toolCallId: 'native-project-final',
          state: 'output-available',
          output: expect.objectContaining({ reported: true, final: true, assignment_id: start.id })
        })
      )
      expect(script.calls).toHaveLength(5)

      const accepted = messages.listAcceptedSessionDeliveries(origin.sessionId)
      expect(accepted.map(({ delivery }) => delivery?.inReplyTo)).toEqual([start.id])
      const final = accepted[0]
      expect(final.delivery).toMatchObject({
        sender: { sessionId: project.mainSessionId },
        replyPolicy: 'none',
        projectEvent: { kind: 'final', sourceId: receipt.id }
      })
      expect(messages.sharesBranch(origin.sessionId, origin.turnRef, final.id)).toBe(true)
      expect(messages.sharesBranch(origin.sessionId, laterBranch.id, final.id)).toBe(false)
      expect(messages.captureHead(origin.sessionId)).toBe(laterBranch.id)
      expect(
        dbh.db.select().from(assistantAssignmentTable).where(eq(assistantAssignmentTable.deliveryId, start.id)).get()
      ).toMatchObject({ outcome: 'success', finalDeliveryId: final.id })
      expect(onDelivery).toHaveBeenCalledWith(work.sessionId)
      expect(onDelivery).toHaveBeenCalledWith(origin.sessionId)
      expect(toolApprovalRegistry.listForSession(project.mainSessionId)).toEqual([])
    })

    it.each(['ordinary', 'project without an assignment'] as const)(
      'rejects unauthorized project-tool calls on a headless %s native root',
      async (scenario) => {
        let user = message('Check the figures.')
        if (scenario === 'project without an assignment') {
          const workspaceId = snapshot.session.workspaceId
          await selectCoordinator()
          personalAssistantService.enableProject({ workspaceId })
          const project = personalAssistantService.ensureProjectCoordinator(workspaceId)
          const upstream = messages.saveMessage({
            sessionId: input.sessionId,
            message: { role: 'assistant', status: 'success', data: { parts: [] } }
          })
          // A genuine envelope with no recorded responsibility must not confer project authority.
          user = dbh.db.transaction((tx) =>
            messages.acceptCoordinatorNoticeTx(tx, {
              senderAgentId: input.agentId,
              senderSessionId: input.sessionId,
              senderMessageId: upstream.id,
              receiverSessionId: project.mainSessionId,
              content: 'Check the figures.'
            })
          )
          input = { ...input, sessionId: project.mainSessionId, agentId: project.agentId }
          snapshot = {
            ...snapshot,
            session: agentSessionService.getById(project.mainSessionId),
            agent: { ...agentService.getAgent(project.agentId)!, model: modelId }
          }
        }
        const onDelivery = await installActualProjectTools()
        setScript([
          assistantReply(
            [
              toolCallPart('unauthorized-native-coordinate', coordinateProjectTool, {
                workspace_id: 'forged-project',
                title: 'Figures',
                message: 'Check the figures.',
                acceptance: 'Report the total.'
              }),
              toolCallPart('unauthorized-native-parent-reply', parentReplyTool, {
                message: 'The total is 41.',
                final: true,
                outcome: 'success'
              })
            ],
            'toolUse'
          ),
          assistantReply('The operations are unavailable.')
        ])
        const { settled } = await mainTurn(user, 'default', true)
        expect((await settled).threw).toBeUndefined()
        const tools = script.calls[0].tools.map(({ name }) => name)
        expect(tools).not.toContain(coordinateProjectTool)
        if (scenario === 'ordinary') expect(tools).not.toContain(parentReplyTool)
        else expect(tools).toContain(parentReplyTool)
        expect(tools).not.toContain('schedule_run_status')
        expect(findToolOutput('unauthorized-native-coordinate')).toMatchObject({ isError: true })
        expect(findToolOutput('unauthorized-native-parent-reply')).toMatchObject({ isError: true })
        expect(dbh.db.select().from(assistantWorkTable).all()).toEqual([])
        expect(dbh.db.select().from(assistantAssignmentTable).all()).toEqual([])
        expect(onDelivery).not.toHaveBeenCalled()
      }
    )

    it.each([
      { delivery: 'always', upload: false, observeOnCreate: false },
      { delivery: 'silent', upload: false, observeOnCreate: false },
      { delivery: 'always', upload: true, observeOnCreate: false },
      { delivery: 'always', upload: true, observeOnCreate: true }
    ])(
      'limits scheduled tools to the private coordinator’s plan ($delivery, upload=$upload, observeOnCreate=$observeOnCreate)',
      async ({ delivery, upload, observeOnCreate }) => {
        await selectCoordinator()
        mocks.useActualCoordinatorTools = true
        const { sessionId, agentId } = input
        const instruction = 'Check the figures.'
        const origin = message(instruction)
        const sources: ReturnType<typeof readPaPlanSourceTx>[] = []
        if (upload) {
          const files = new FileManager()
          MockApplicationUtils.setService('FileManager', files)
          const file = await files.createInternalEntry({
            source: 'bytes',
            data: Buffer.from('risk,41'),
            name: 'figures',
            ext: 'csv',
            cleanupPolicy: 'delete_when_unreferenced'
          })
          replaceAgentSessionMessagePartsTx(dbh.db, {
            sessionId,
            messageId: origin.id,
            timestampMs: Date.now(),
            parts: [
              { type: 'text', text: instruction },
              withCherryMeta(
                { type: 'file', url: files.getUrl(file.id), filename: 'figures.csv', mediaType: 'text/csv' },
                { fileEntryId: file.id }
              )
            ]
          })
          dbh.db
            .insert(agentSessionMessageFileRefTable)
            .values({ sourceId: origin.id, fileEntryId: file.id, role: 'attachment' })
            .run()
          sources.push(readPaPlanSourceTx(dbh.db, sessionId, origin.id, 'f1'))
        }
        const schedule = jobScheduleService.create({
          type: 'agent.task',
          trigger: { kind: 'interval', ms: 60_000 },
          jobInputTemplate: {},
          catchUpPolicy: { kind: 'skip-missed' },
          metadata: {
            paPlan: {
              revision: 1,
              operationKey: uuid(),
              intentDigest: 'intent',
              owner: 'global',
              ownerSessionId: sessionId,
              reportSessionId: sessionId,
              targetAuthoritySessionId: sessionId,
              originSessionId: sessionId,
              originSourceRef: origin.id,
              execution: 'coordinate',
              targetAgentId: agentId,
              targetSessionId: sessionId,
              awareness: 'lookup',
              delivery,
              instruction,
              timezone: 'UTC',
              sources,
              observeOnCreate
            }
          }
        })
        const runId = uuid()
        const inputMessageId = uuid()
        const assistantMessageId = uuid()
        const user = dbh.db.transaction((tx) => {
          tx.insert(agentTaskRunTable)
            .values({
              id: runId,
              taskId: schedule.id,
              agentId,
              targetSessionId: sessionId,
              planRevision: 1,
              trigger: 'schedule',
              status: 'running',
              scheduledAt: Date.now(),
              handoffAt: Date.now(),
              inputMessageId,
              assistantMessageId
            })
            .run()
          const branch = reserveManagedScheduleContextTx(tx, sessionId, requireScheduledScopeTx(tx, sessionId, runId))
          const [request] = messages.saveMessagesTx(tx, {
            ...branch,
            sessionId,
            managedScheduleRunId: runId,
            messages: [
              {
                id: inputMessageId,
                role: 'user',
                status: 'success',
                data: { parts: [{ type: 'text', text: instruction }] }
              },
              { id: assistantMessageId, role: 'assistant', status: 'pending', data: { parts: [] } }
            ]
          })
          messages.linkReplyTx(tx, sessionId, [inputMessageId], assistantMessageId)
          return request
        })
        input = { ...input, headless: true, managedSchedule: { runId, inputMessageId, assistantMessageId } }
        mocks.interaction.mockReturnValue({ currentTurn: 'headless', userResponse: 'unavailable' })
        if (upload) {
          MockApplicationUtils.setService('AgentSessionRuntimeService', {
            ...application.get('AgentSessionRuntimeService'),
            inspect: () => ({ status: 'active', assistantMessageId })
          })
          onTestFinished(() => MockApplicationUtils.resetServices())
          setScript([
            assistantReply(
              [
                toolCallPart('read-approved', 'schedule_read_source', {
                  ref: createAssistantFileAttachmentHandle(sources[0].fileEntryId!)
                }),
                toolCallPart('read-other', 'schedule_read_source', { ref: 'f2' }),
                toolCallPart('forge-record', 'schedule_record_observation', { observation: 'risk,41' }),
                toolCallPart('read-history', 'schedule_previous_observation', {})
              ],
              'toolUse'
            ),
            assistantReply('Checked current figures.')
          ])
        }
        const { connection, events } = await connect()
        await connection.send({ message: user })
        await done(events)
        expect(events.filter((event) => event.type === 'error')).toEqual([])
        const run = dbh.db.select().from(agentTaskRunTable).where(eq(agentTaskRunTable.id, runId)).get()
        expect(run?.executionStartedAt).toEqual(expect.any(Number))
        const offered = script.calls[0].tools.map(({ name }) => name)
        expect(offered).toContain(dispatch)
        expect(offered).toContain('tool_search')
        expect(offered).not.toContain('mcp__schedules__cron')
        expect(offered.includes('schedule_read_source')).toBe(upload)
        if (upload) {
          const read = findToolOutput('read-approved')!
          expect(read, messageText(read)).toMatchObject({ isError: false })
          expect(messageText(read)).toContain('risk,41')
          expect(offered).not.toContain('schedule_record_observation')
          expect(offered).not.toContain('schedule_previous_observation')
          for (const id of ['read-other', 'forge-record', 'read-history'])
            expect(findToolOutput(id)).toMatchObject({ isError: true })
          expect(run).toMatchObject({ observationRef: null, observedAt: null })
        }
        expect(offered.includes('schedule_request_delivery')).toBe(delivery === 'always')
        expect(offered.includes('mcp__workspace__send_to_user')).toBe(delivery === 'always')
      }
    )

    it('denies delegation even during an authenticated headless coordinator receipt', async () => {
      await selectCoordinator()
      const anchor = message('Check the figures')
      const receipt = seedCoordinatorReceipt(dbh.db, input.sessionId, { anchor: anchor.id })
      setScript([call('headless-dispatch'), assistantReply('Finished')])
      const { settled } = await mainTurn(receipt, 'bypassPermissions', true)
      expect((await settled).threw).toBeUndefined()
      expect(script.calls[0].tools.map((tool) => tool.name)).toContain(dispatch)
      expect(script.calls[1].messages).toContainEqual(
        expect.objectContaining({
          role: 'toolResult',
          toolName: dispatch,
          isError: true,
          content: expect.arrayContaining([
            expect.objectContaining({ text: expect.stringContaining('requires an interactive user turn') })
          ])
        })
      )
      expect(mocks.coordinatorDispatch).not.toHaveBeenCalled()
    })

    it('blocks the native tool in plan mode through the shared approval gate', async () => {
      await selectCoordinator()
      setScript([call('plan-dispatch'), assistantReply('Finished')])
      const { settled } = await mainTurn(message('Check the figures'), 'plan')
      expect((await settled).threw).toBeUndefined()
      expect(script.calls[1].messages).toContainEqual(
        expect.objectContaining({
          role: 'toolResult',
          toolName: dispatch,
          isError: true
        })
      )
      expect(mocks.coordinatorDispatch).not.toHaveBeenCalled()
    })

    it('denies a call if its original input loses the active reply after the model sees the tool', async () => {
      await selectCoordinator()
      const held = gate()
      script = respondingModel((_request, index) =>
        index === 1 ? held.wait(call('stale-dispatch')) : assistantReply('Finished')
      )
      const user = message('Check the figures')
      const { settled } = await mainTurn(user, 'bypassPermissions')
      await held.reached
      try {
        expect(script.calls[0].tools.map((tool) => tool.name)).toContain(dispatch)
        dbh.db
          .update(agentSessionMessageTable)
          .set({ replyId: null })
          .where(eq(agentSessionMessageTable.id, user.id))
          .run()
      } finally {
        held.open()
      }
      expect((await settled).threw).toBeUndefined()
      expect(script.calls[1].messages).toContainEqual(
        expect.objectContaining({
          role: 'toolResult',
          toolName: dispatch,
          isError: true
        })
      )
      expect(script.calls[1].tools).toEqual(script.calls[0].tools)
      expect(mocks.coordinatorDispatch).not.toHaveBeenCalled()
    })

    it.each(['ordinary', 'worker', 'unbound coordinator'] as const)(
      'denies attempted coordinator calls from the %s root',
      async (role) => {
        if (role === 'unbound coordinator') await selectCoordinator()
        if (role === 'worker') {
          dbh.db
            .update(agentSessionTable)
            .set({ purpose: 'worker' })
            .where(eq(agentSessionTable.id, input.sessionId))
            .run()
          snapshot.session = agentSessionService.getById(input.sessionId)
        }
        setScript([call('untrusted-dispatch'), assistantReply('Finished')])
        const { connection, events } = await connect()
        await connection.send({ message: message('Check the figures') })
        await done(events)
        const offered = script.calls[0].tools.map(({ name }) => name)
        expect(offered.includes(dispatch)).toBe(role === 'unbound coordinator')
        expect(offered).not.toContain('schedule_request_delivery')
        expect(offered).not.toContain('schedule_read_source')
        expect(script.calls[1].messages).toContainEqual(
          expect.objectContaining({
            role: 'toolResult',
            toolName: dispatch,
            isError: true
          })
        )
        expect(mocks.coordinatorDispatch).not.toHaveBeenCalled()
      }
    )
  })

  it('keeps the serialized Pi coordinator prefix stable across a receipt and a cold reopen', async () => {
    await selectCoordinator()
    mocks.useActualCoordinatorTools = true
    const { assertCoordinatorReceipt, readCoordinatorFacts } = await vi.importActual<typeof PaAccess>(
      '@main/ai/agentSession/paAccess'
    )
    mocks.coordinatorFacts.mockImplementation(readCoordinatorFacts)
    sharedHosts()
    const gateway = await vi.importActual<typeof GatewayBinding>('./gatewayModelBinding')
    mocks.binding.mockImplementation(gateway.createPiGatewayModelBinding)
    const transport = application.get('ApiGatewayService')
    const transports = transport.createAgentObjectTransports
    type Body = Parameters<NonNullable<ReturnType<typeof transports>['openai-completions']>>[0]
    const requests: Pick<Body, 'messages' | 'tools'>[] = []
    const unexpectedProtocol = async (): Promise<never> => {
      throw new Error('Expected an OpenAI Chat Completions request')
    }
    transport.createAgentObjectTransports = () => ({
      'openai-responses': unexpectedProtocol,
      'anthropic-messages': unexpectedProtocol,
      'google-generative-ai': unexpectedProtocol,
      'openai-completions': async (body) => {
        requests.push({ messages: body.messages, tools: body.tools ?? [] })
        return {
          status: 200,
          headers: new Headers(),
          events: (async function* () {
            yield {
              id: uuid(),
              object: 'chat.completion.chunk',
              created: 1,
              model: body.model,
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Recorded answer' }, finish_reason: 'stop' }]
            }
          })()
        }
      }
    })
    onTestFinished(() => {
      transport.createAgentObjectTransports = transports
    })

    const { connection, events } = await connect()
    const { sessionId } = input
    const anchor = message('Check A and B independently.')
    await connection.send({ message: anchor })
    await done(events)
    expect(events.filter((event) => event.type === 'error')).toEqual([])

    const result = 'The assigned review has returned.'
    const receipt = seedCoordinatorReceipt(dbh.db, sessionId, {
      anchor: anchor.id,
      text: result,
      requestId: 'review-4'
    })
    const replyId = uuid()
    dbh.db.transaction((tx) => {
      assertCoordinatorReceipt(sessionId, receipt.id, tx)
      messages.saveMessagesTx(tx, {
        sessionId,
        parentId: receipt.id,
        messages: [{ id: replyId, role: 'assistant', status: 'pending', data: { parts: [] } }]
      })
      expect(messages.claimSessionDeliveryTx(tx, sessionId, receipt.id, replyId)?.delivery?.status).toBe('delivering')
    })
    messages.linkReply(sessionId, [receipt.id], replyId)

    events.length = 0
    mocks.interaction.mockReturnValue({ currentTurn: 'headless', userResponse: 'unavailable' })
    await connection.send({ message: receipt })
    await done(events)
    expect(events.filter((event) => event.type === 'error')).toEqual([])
    const handle = connection['handle']!
    const original = await lookupNativeInput(input.sessionId, connection.contextId!, receipt.id)
    const duplicate = await handle.durable.submitTurn({ inputId: runtimeId(receipt.id), text: 'Duplicate receipt' })
    expect(duplicate.status).toBe('acknowledged')
    if (duplicate.status !== 'acknowledged') throw new Error('The duplicate receipt lost its native input')
    expect(original).toMatchObject({
      status: 'confirmed',
      value: { found: true, input: { nativeInput: duplicate.nativeInput, outcome: 'completed' } }
    })
    messages.saveMessage({
      sessionId,
      message: {
        id: replyId,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: text(events) }] }
      }
    })
    messages.finalizeSessionDelivery({
      requestSessionId: sessionId,
      requestMessageId: receipt.id,
      assistantMessageId: replyId,
      outcome: 'success'
    })
    expect(messages.getSessionMessage(sessionId, receipt.id).delivery?.status).toBe('consumed')

    await connection.close()
    driver = new PiDurableRuntimeDriver()
    mocks.interaction.mockReturnValue({ currentTurn: 'interactive', userResponse: 'stream' })
    const reopened = await connect()
    const nextUser = message('Which option should I choose?')
    await reopened.connection.send({ message: nextUser })
    await done(reopened.events)

    expect(requests).toHaveLength(3)
    const [initial, received, followup] = requests
    const system = JSON.stringify(initial.messages[0])
    expect(system).toContain('You are the Personal Assistant coordinator in Cherry Studio.')
    expect(system).not.toContain('respond in Chinese')
    expect(JSON.stringify(received.messages.slice(0, initial.messages.length))).toBe(JSON.stringify(initial.messages))
    expect(JSON.stringify(followup.messages.slice(0, received.messages.length))).toBe(JSON.stringify(received.messages))
    const tools = JSON.stringify(initial.tools)
    expect(tools).toContain('mcp__schedules__cron')
    expect(tools).not.toContain('schedule_run_status')
    expect(tools).not.toContain('schedule_request_delivery')
    expect(tools).not.toContain('schedule_read_source')
    expect(JSON.stringify(received.tools)).toBe(tools)
    expect(JSON.stringify(followup.tools)).toBe(tools)
    expect(JSON.stringify([...(followup.tools ?? [])].reverse())).not.toBe(tools)
    const receiptInput = received.messages.at(-1)
    expect(receiptInput).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: expect.stringContaining(result) },
        {
          type: 'text',
          text: expect.stringContaining(`<result input_id="${receipt.id}" delivery_id="review-4" status="completed" />`)
        }
      ]
    })
    const resultBlock = receiptInput?.role === 'user' && Array.isArray(receiptInput.content) && receiptInput.content[0]
    if (!resultBlock || resultBlock.type !== 'text') throw new Error('The receipt body was not sent as text')
    const reminderFacts = (messages: Body['messages']) =>
      messages.flatMap((entry) =>
        entry.role === 'user' && Array.isArray(entry.content)
          ? entry.content.flatMap((part) =>
              part.type === 'text'
                ? [...part.text.matchAll(/<(request|result) input_id="([A-Za-z0-9_.:-]+)"/g)].map(
                    ([, kind, inputId]) => ({
                      kind,
                      inputId
                    })
                  )
                : []
            )
          : []
      )
    expect(reminderFacts(followup.messages)).toEqual([
      { kind: 'request', inputId: anchor.id },
      { kind: 'result', inputId: receipt.id },
      { kind: 'request', inputId: nextUser.id }
    ])
    expect(JSON.stringify(followup.messages)).not.toContain('cherryInputId')
    expect(messages.getSessionMessage(sessionId, receipt.id).data.parts).toEqual(receipt.data.parts)

    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, receipt.delivery!.sender.sessionId))
      .run()
    expect(readCoordinatorFacts(sessionId, receipt.id)).toEqual([])
    expect(() => assertCoordinatorReceipt(sessionId, receipt.id)).toThrow()
    await reopened.connection.close()
    driver = new PiDurableRuntimeDriver()
    const restored = await connect()
    const verifyAgain = message('What can I verify now?')
    await restored.connection.send({ message: verifyAgain })
    await done(restored.events)
    expect(requests).toHaveLength(4)
    expect(JSON.stringify(requests[3].messages.slice(0, followup.messages.length))).toBe(
      JSON.stringify(followup.messages)
    )
    expect(reminderFacts(requests[3].messages)).toEqual([
      ...reminderFacts(followup.messages),
      { kind: 'request', inputId: verifyAgain.id }
    ])
    expect(JSON.stringify(messages.getSessionMessage(sessionId, receipt.id))).not.toContain('<system-reminder>')
  })

  it('freezes only the edited input on placement and never backfills a previous empty reminder', async () => {
    await selectCoordinator()
    const held = answerByInput()
    const { connection, events } = await connect()
    const first = message('first')
    await connection.send({ message: first })
    await held.reached
    const queued = messages.saveMessage({
      sessionId: input.sessionId,
      stageFollowup: true,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'discarded second' }] } }
    })
    const parts = [{ type: 'text' as const, text: 'edited second' }]
    const editor = { id: 'editor', isLive: (id: string) => id === 'editor' }
    const edit = { inputId: queued.id, revision: 0, token: uuid() }
    try {
      await expect(submitBusy(connection, 'followUp', queued)).resolves.toMatchObject({ status: 'acknowledged' })
      await expect(connection.changeFollowups({ ...edit, type: 'begin-edit' }, undefined, editor)).resolves.toBe(true)
      await expect(connection.changeFollowups({ ...edit, type: 'edit', parts }, undefined, editor)).resolves.toBe(true)
      mocks.coordinatorFacts.mockImplementation((_sessionId, inputId) => [{ kind: 'request', inputId }])
    } finally {
      held.open()
    }
    await done(events)
    expect(script.calls).toHaveLength(2)
    const users = script.calls[1].messages.filter((entry) => entry.role === 'user')
    expect(users[0]).toEqual(script.calls[0].messages.find((entry) => entry.role === 'user'))
    expect(users.at(-1)?.content).toEqual([
      { type: 'text', text: expect.stringContaining('edited second') },
      { type: 'text', text: expect.stringContaining(`<request input_id="${queued.id}" />`) }
    ])
    expect(JSON.stringify(users)).not.toContain('discarded second')
    expect(JSON.stringify(users)).not.toContain('cherryInputId')
    expect(messages.getSessionMessage(input.sessionId, queued.id).data.parts).toEqual(parts)
  })

  it('keeps a root receipt out of the inherited child and native compaction requests', async () => {
    await selectCoordinator()
    mocks.binding.mockImplementation(async () =>
      createTestBinding({ model: { ...MODEL, contextWindow: 1_000_000 }, stream: script.model })
    )
    setScript([
      assistantReply(
        [
          subagentCall('fork-review', {
            description: 'review',
            prompt: 'Verify the figures.',
            background: false,
            fork: true
          })
        ],
        'toolUse'
      ),
      assistantReply('The child verified the figures.'),
      assistantReply('The coordinator acknowledges the review.'),
      assistantReply('Recorded recent context.'),
      assistantReply('Keep the user’s objective and the review decision.'),
      assistantReply('The coordinator continued after reopening.')
    ])

    const { connection, events } = await connect()
    const receipt = message('Work receipt on the coordinator root.')
    mocks.coordinatorFacts.mockImplementation((sessionId, inputId) =>
      sessionId === input.sessionId && inputId === receipt.id
        ? [
            {
              kind: 'result',
              inputId: receipt.id,
              workId: 'root-work',
              revision: 1,
              deliveryId: 'root-receipt',
              status: 'completed'
            }
          ]
        : []
    )
    await connection.send({ message: receipt })
    await done(events, CHILD_WAIT.timeout)
    expect(script.calls).toHaveLength(3)
    const [initial, child, parent] = script.calls
    const receiptBlock = {
      type: 'text',
      text: expect.stringContaining(
        `<result input_id="${receipt.id}" work_id="root-work" revision="1" delivery_id="root-receipt" status="completed" />`
      )
    }
    expect(initial.messages.findLast((message) => message.role === 'user')?.content).toContainEqual(receiptBlock)
    expect(parent.messages.findLast((message) => message.role === 'user')?.content).toContainEqual(receiptBlock)
    expect(JSON.stringify(child.messages)).toContain('Work receipt on the coordinator root.')
    expect(JSON.stringify(child.messages)).toContain('Verify the figures.')
    expect(child.systemPrompt).toContain('Stored instructions for an inherited child.')
    expect(child.systemPrompt).toContain('respond in Chinese')
    expect(JSON.stringify(child.messages)).not.toContain('<system-reminder>')
    expect(JSON.stringify(child.messages)).not.toContain(receipt.id)

    events.length = 0
    await connection.send({ message: message('Recent context '.repeat(8000)) })
    await done(events)
    events.length = 0
    await connection.send({ message: message('/compact') })
    await done(events)
    expect(events).toContainEqual(expect.objectContaining({ type: 'compaction-complete', anchor: expect.anything() }))
    const summary = script.calls.at(-1)!
    expect(summary.systemPrompt).toContain('context summarization assistant')
    expect(JSON.stringify(summary.messages)).not.toContain('<system-reminder>')
    expect(JSON.stringify(summary.messages)).not.toContain(receipt.id)

    await connection.close()
    driver = new PiDurableRuntimeDriver()
    const reopened = await connect()
    await reopened.connection.send({ message: message('Continue from the summary.') })
    await done(reopened.events)
    const latest = script.calls.at(-1)!
    expect(JSON.stringify(latest.messages)).toContain('Keep the user’s objective and the review decision.')
    expect(JSON.stringify(latest.messages)).not.toContain('<system-reminder>')
  })
  it.skipIf(process.platform === 'win32')(
    'keeps a retained Bash result across control changes and failed model requests',
    { tags: ['native/macos'] },
    async () => {
      const notifications = new AgentTaskNotificationService()
      MockApplicationUtils.setService('AgentTaskNotificationService', notifications)
      onTestFinished(async () => {
        await notifications._doStop()
        MockApplicationUtils.resetServices()
      })
      await notifications._doInit()
      const start = vi.spyOn(terminalService, 'start')
      snapshot.agent.disabledTools = ['shell_task_stop']
      const desktop = await DurableDesktopModule.prepareDurableDesktop(input)
      const fake = fauxProvider({ tokensPerSecond: 100000 })
      const requests: string[] = []
      fake.setResponses(
        [0, 1, 2].map((step) => (context) => {
          requests.push(JSON.stringify(context.messages))
          return step === 0
            ? fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'Invalid model route' })
            : fauxAssistantMessage('Done')
        })
      )
      const models = createModels()
      models.setProvider(fake.provider)
      const native = await Harness.open(new MemoryStorage(), { registry: desktop.registry, models }, BACKGROUND_CONTEXT)
      try {
        const conversation = await native.createConversation(
          {
            ownership: { kind: 'ownerless' },
            agent: { ...desktop.agentConfig, model: { provider: 'faux', modelId: 'faux-1' } }
          },
          BACKGROUND_CONTEXT
        )
        snapshot.agent.disabledTools = []
        const previous = await DurableDesktopModule.prepareDurableDesktop(input)
        const bash = previous.registry
          .snapshot()
          .installed()
          .flatMap((extension) => extension.tools ?? [])
          .find((tool) => tool.name === 'bash')!
        const api = {
          env: previous.environment,
          conversationId: conversation.id,
          taskId: 'tool-task',
          callId: 'bg',
          output: vi.fn(),
          retainedOutput: () => ({ text: '', truncated: false }),
          diagnostic: vi.fn()
        } as unknown as ToolExecutionApi
        try {
          await bash.execute({ command: '/bin/sleep 0.5; exit 7', run_in_background: true }, api, BACKGROUND_CONTEXT)
          expect(start.mock.calls[0][0].launch).not.toHaveProperty('deadlineAt')
          snapshot.agent.disabledTools = ['shell_task_stop']
          await previous.reconcile(input, true)
          const now = Date.now()
          await bash.execute({ command: 'true' }, { ...api, callId: 'after-disable' }, BACKGROUND_CONTEXT)
          expect(start.mock.calls[1][0].launch).toMatchObject({ deadlineAt: expect.any(Number) })
          expect((start.mock.calls[1][0].launch as { deadlineAt: number }).deadlineAt).toBeGreaterThanOrEqual(
            now + 120000
          )
        } finally {
          await previous.close()
        }
        const { lease } = start.mock.calls[0][0]
        await vi.waitFor(() => expect(terminalService.list(lease.conversationId)[0].cleanup).toBe('confirmed'), {
          timeout: 5000
        })
        const executionId = terminalService.list(lease.conversationId)[0].id
        native.resume()
        for (const requestId of ['failed', 'one', 'two']) {
          const submission = await conversation.submit(
            { type: 'input', content: 'Status?', requestId },
            BACKGROUND_CONTEXT
          )
          await submission.wait(BACKGROUND_CONTEXT)
        }
        expect(requests).toHaveLength(3)
        expect(requests[0]).toContain(executionId)
        expect(requests[1]).toContain(executionId)
        expect(requests[2]).not.toContain(executionId)
        const entries = await conversation.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT)
        expect(JSON.stringify(entries.items)).not.toContain(executionId)
      } finally {
        await native.close(BACKGROUND_CONTEXT)
        await desktop.close()
      }
    }
  )

  function useDoctorAgent() {
    vi.mocked(application.getPath).mockReturnValueOnce(join('resources', 'builtin-agents'))
    const defaults = loadBuiltinAgentDefaults('doctor', 'en-US')
    snapshot.agent = { ...snapshot.agent, ...defaults, disabledTools: [...(defaults.disabledTools ?? [])] }
    dbh.db.update(agentSessionTable).set({ type: 'background' }).where(eq(agentSessionTable.id, input.sessionId)).run()
    input.headless = true
    mocks.interaction.mockReturnValue({ currentTurn: 'headless', userResponse: 'unavailable' })
  }

  async function registerBranchContextPlugin(getBranch: () => string | null) {
    BaseService.resetInstances()
    onTestFinished(() => BaseService.resetInstances())
    const registry = new PluginRegistryService()
    const provider = vi.fn(async () => {
      const branch = getBranch()
      return branch === null ? null : { id: 'git', content: `Current branch: ${branch}` }
    })
    await registry.registerPlugin(
      defineServerPlugin({
        hooks: [{ id: agentContextProviderHook.id, onError: 'pass' }],
        id: 'fixture.git',
        setup: (ctx) => {
          ctx.hooks.tap(agentContextProviderHook, provider)
        }
      })
    )
    MockApplicationUtils.setService('PluginRegistryService', registry)
    onTestFinished(() => MockApplicationUtils.resetServices())
    return provider
  }

  it('runs a headless Doctor turn with a real report tool and no native file or execution tools', async () => {
    useDoctorAgent()
    const { buildAgentMcpServers } = await vi.importActual<typeof AgentMcpServers>('../agentMcpServers')
    mocks.mcpServers.mockImplementation(buildAgentMcpServers)
    MockApplicationUtils.setService('DoctorAgentService', {
      reportBindingForSession: (sessionId: string) => {
        if (sessionId !== input.sessionId) throw new Error('Wrong Doctor session')
        return { scope: 'global', reportRunId: 'doctor-report' }
      },
      reportForSession: () => ({ checks: ['diagnostic-marker'] })
    })
    onTestFinished(() => MockApplicationUtils.resetServices())
    setScript([
      assistantReply([toolCallPart('search', 'tool_search', { query: 'mcp__app__report', limit: 1 })], 'toolUse'),
      assistantReply([toolCallPart('report', 'mcp__app__report', {})], 'toolUse'),
      assistantReply('Diagnosis complete')
    ])

    const { connection, events } = await connect()
    await connection.send({ message: message('Analyze this report') })
    await done(events, 5000)

    const offeredTools = script.calls[0].tools.map(({ name }) => name)
    expect(offeredTools).toContain('tool_search')
    for (const name of [
      'read',
      'write',
      'edit',
      'bash',
      'powershell',
      'codemode',
      'terminal_open',
      'terminal_send',
      'terminal_signal',
      'terminal_read',
      'terminal_list',
      'terminal_close',
      'shell_task_list',
      'shell_task_read',
      'shell_task_stop'
    ]) {
      expect(offeredTools).not.toContain(name)
    }
    expect(script.calls[1].tools.map(({ name }) => name)).toContain('mcp__app__report')
    expect(script.calls[2].messages).toContainEqual(
      expect.objectContaining({
        role: 'toolResult',
        toolName: 'mcp__app__report',
        isError: false,
        content: [expect.objectContaining({ text: expect.stringContaining('diagnostic-marker') })]
      })
    )
    expect(text(events)).toContain('Diagnosis complete')
    const completion = events.find((event) => event.type === 'turn-complete')
    expect(completion).toBeDefined()
    expect(completion?.status).toBeUndefined()
  })

  // AC6: Durable has no structured final answer, so a task run asks once more for a result it did not return.
  it.each([
    { name: 'asks once for a missing result', run: true, answers: ['PR #12 needs review.', RESULT], calls: 2 },
    { name: 'lets the second answer stand', run: true, answers: ['PR #12 needs review.', 'Still prose.'], calls: 2 },
    { name: 'accepts a valid first result', run: true, answers: [RESULT], calls: 1 },
    { name: 'leaves other sessions alone', run: false, answers: ['PR #12 needs review.'], calls: 1 }
  ])('$name', async ({ run, answers, calls }) => {
    snapshot.taskRunResult = run
    setScript([...answers, 'never requested'].map((answer) => assistantReply(answer)))

    const { connection, events } = await connect()
    await connection.send({ message: message('Run the scheduled task') })
    await done(events, 5000)

    expect(script.calls).toHaveLength(calls)
    if (calls === 2) {
      expect(script.calls[1].messages).toContainEqual(
        expect.objectContaining({ role: 'user', content: TASK_RUN_RESULT_CORRECTION })
      )
    }
    const replyTexts = projected(events)
      .filter((message) => message.role === 'assistant')
      .flatMap((message) => message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])))
    expect(replyTexts.at(-1)).toBe(answers[calls - 1])
    expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(1)
  })

  it('stops a recovered Doctor analysis before repeating the model request', async () => {
    useDoctorAgent()
    holdResponse('Diagnosis in progress')
    const { connection, events } = await connect()
    const user = message('Analyze this report')
    await connection.send({ message: user })
    await expect.poll(() => text(events), APPROVAL_WAIT).toContain('Diagnosis in progress')
    const contextId = connection.contextId!
    await connection.close()

    setScript([assistantReply('Restarted analysis')])
    const restarted = new PiDurableRuntimeDriver((_root, recovered) => {
      connections.push(recovered)
    })
    await restarted.recoverWork()
    await expect
      .poll(() => lookupNativeInput(input.sessionId, contextId, user.id), APPROVAL_WAIT)
      .toMatchObject({ status: 'confirmed', value: { found: true, input: { outcome: 'aborted' } } })
    expect(script.calls).toHaveLength(0)
  })

  it.each([10, 90])('honors Stop while the task context reading is pending (%i%% used)', async (used) => {
    snapshot.model.contextWindow = 100
    snapshot.compactionPercent = 60
    const { connection, events, handle } = await connect()
    const reading = gate()
    vi.spyOn(handle, 'contextUsage').mockImplementationOnce(async () => {
      await reading.wait(undefined)
      return {
        status: 'confirmed',
        value: {
          model: 'test-model',
          revision: 'current',
          contextWindow: 100,
          basis: 'current-context',
          used: { tokens: used, precision: 'estimated' }
        }
      }
    })
    const submit = vi.spyOn(handle.durable, 'submitTurn')
    const compact = vi.spyOn(handle.durable, 'compact')
    const sending = connection.send({ message: message('Pending task input') })
    try {
      await reading.reached
      await connection.interrupt()
    } finally {
      reading.open()
    }
    await sending
    await expect.poll(() => events.some((event) => event.type === 'stop-confirmed')).toBe(true)
    expect(submit).not.toHaveBeenCalled()
    expect(compact).not.toHaveBeenCalled()
    expect(events).toContainEqual({ type: 'turn-complete', status: 'paused' })
    await connection.send({ message: message('Continue after Stop') })
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('stops the admitted input when reference initialization is still pending', async () => {
    holdResponse('continuation in progress')
    const { connection, events, handle, nativeInputs } = await connect()
    const initializing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const initialize = handle.durable.initializeContext.bind(handle.durable)
    vi.spyOn(handle.durable, 'initializeContext').mockImplementationOnce(async (context) => {
      initializing.resolve()
      await release.promise
      await initialize(context)
    })
    const user = message('Continue the earlier conversation')
    const sending = connection.send({
      message: user,
      context: [{ type: 'text', text: 'Earlier conversation: remember mango' }]
    })
    await initializing.promise
    const stopping = connection.interrupt()
    await new Promise<void>((resolve) => setImmediate(resolve))
    release.resolve()
    await Promise.all([sending, stopping])
    await expect
      .poll(() => nativeInputs.some((state) => state.inputId === user.id && state.outcome === 'aborted'))
      .toBe(true)
    await expect.poll(() => events.some((event) => event.type === 'stop-confirmed')).toBe(true)
  })

  it('sends imported Claude tool calls and results as text on the first durable turn', async () => {
    const root = join(directory, 'claude-history')
    mkdirSync(root)
    const records = [
      'Generated setup',
      'Find the invoice',
      [{ type: 'tool_use', id: 'call', name: 'lookup', input: { query: 'invoice search' } }],
      [{ type: 'tool_result', tool_use_id: 'call', content: 'Invoice 42' }]
    ].map((content, index) =>
      JSON.stringify({
        sessionId: 'history',
        version: '2.1.284',
        uuid: String(index),
        parentUuid: index ? String(index - 1) : null,
        timestamp: '2026-01-01T00:00:00Z',
        type: index === 2 ? 'assistant' : 'user',
        isMeta: index === 0,
        message: { content }
      })
    )
    writeFileSync(join(root, 'history.jsonl'), records.join('\n'))
    const importer = new ConversationImportService()
    const scan = await importer.discover('window', 'claude-code', root)
    const refs = scan.candidates.map((candidate) => candidate.ref)
    const preview = await importer.preview(
      'window',
      scan.scanId,
      input.agentId,
      refs.map((ref) => ({ ref }))
    )
    const [imported] = await importer.commit('window', preview.previewId, refs)
    expect(imported).toMatchObject({ status: 'imported', initialization: 'ready' })
    input = { ...input, sessionId: imported.sessionId! }
    const storedSetup = messages.listSessionMessages(input.sessionId, { limit: 10 }).items.at(-1)
    expect(storedSetup).toMatchObject({ role: 'user', provenance: { source: 'claude-code', isSetup: true } })
    snapshot.session = agentSessionService.getById(input.sessionId)
    const current = await connect()
    const prompt = message('Continue the search')
    await current.connection.send({ message: prompt, context: await readSessionHistory(input.sessionId, prompt.id) })
    await done(current.events)
    expect(script.calls).toHaveLength(1)
    const request = JSON.stringify(script.calls[0].messages)
    expect(request).toMatch(
      /Generated setup[\s\S]*Find the invoice[\s\S]*Historical tool call: lookup[\s\S]*invoice search[\s\S]*Historical tool result: lookup[\s\S]*Invoice 42[\s\S]*Continue the search/
    )
    expect(script.calls[0].messages.some((message) => message.role === 'toolResult')).toBe(false)
  })

  it('continues unbound history on separate native branches and retains it after reopening', async () => {
    const user = message('Remember mango')
    const selected = messages.saveMessage({
      sessionId: input.sessionId,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Mango recorded' }] } }
    })
    const sibling = messages.saveMessage({
      sessionId: input.sessionId,
      parentId: user.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Sibling banana' }] } }
    })
    messages.selectBranch(input.sessionId, selected.id)
    input.branchHead = selected.id
    const first = await connect()
    expect(script.calls).toHaveLength(0)
    const prompt = message('Continue mango')
    await first.connection.send({ message: prompt, context: await readSessionHistory(input.sessionId, prompt.id) })
    const answer = await savedAnswer(first)
    const firstRequest = JSON.stringify(script.calls[0].messages)
    expect(firstRequest).toContain('Remember mango')
    expect(firstRequest).toContain('Mango recorded')
    expect(firstRequest).not.toContain('Sibling banana')
    await first.connection.close()

    messages.selectBranch(input.sessionId, sibling.id)
    input.branchHead = sibling.id
    setScript([assistantReply('Sibling continued')])
    const other = await connect()
    expect(other.connection.contextId).not.toBe(first.connection.contextId)
    const siblingPrompt = message('Continue banana')
    await other.connection.send({
      message: siblingPrompt,
      context: await readSessionHistory(input.sessionId, siblingPrompt.id)
    })
    await savedAnswer(other)
    const siblingRequest = JSON.stringify(script.calls[0].messages)
    expect(siblingRequest).toContain('Remember mango')
    expect(siblingRequest).toContain('Sibling banana')
    expect(siblingRequest).not.toContain('Mango recorded')
    await other.connection.close()

    messages.selectBranch(input.sessionId, answer.id)
    input.branchHead = answer.id
    setScript([assistantReply('Resumed')])
    const reopened = await connect()
    const followup = message('What did I say?')
    expect(await readSessionHistory(input.sessionId, followup.id)).toBeUndefined()
    await reopened.connection.send({ message: followup })
    await savedAnswer(reopened)
    const resumedRequest = JSON.stringify(script.calls[0].messages)
    expect(resumedRequest).toContain('Mango recorded')
    expect(resumedRequest).not.toContain('Sibling banana')
    expect(resumedRequest.match(/Previous conversation history/g)).toHaveLength(1)
  })
  it.each(['store', 'conversation', 'binding', 'corrupt', 'missing-tasks-table', 'missing-durable-metadata-table'])(
    'continues from product history after losing the native %s',
    async (missing) => {
      runtimeDriverRegistry.register(driver)
      const reserved = prepareDurableBranch(input.sessionId)
      const backend = await createDurableBackend(reserved.durableStoreId!)
      const path = application.getPath('feature.agents.durable.stores', backend.fileName)
      const emptyStore = readFileSync(path)

      const first = await connect()
      const previous = message('Remember the blue notebook')
      await first.connection.send({ message: previous })
      const answer = await savedAnswer(first)
      messages.saveMessage({
        sessionId: input.sessionId,
        parentId: previous.id,
        message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Sibling branch' }] } }
      })
      await first.connection.close()
      if (missing === 'binding') {
        application.get('DbService').withWriteTx((tx) => contexts.detachBranchTx(tx, reserved.id))
      } else {
        if (missing === 'store') unlinkSync(path)
        else if (missing === 'corrupt') writeFileSync(path, 'corrupted-sqlite-bytes')
        else if (missing === 'missing-tasks-table' || missing === 'missing-durable-metadata-table') {
          const db = new DatabaseSync(path)
          try {
            db.exec(missing === 'missing-tasks-table' ? 'DROP TABLE tasks' : 'DROP TABLE durable_metadata')
          } finally {
            db.close()
          }
        } else writeFileSync(path, emptyStore)
      }

      messages.selectBranch(input.sessionId, answer.id)
      input.branchHead = answer.id
      const damaged = missing === 'missing-durable-metadata-table' ? readFileSync(path) : undefined
      if (missing !== 'binding') await expect(driver.connect(input)).rejects.toThrow()
      input.headless = false
      setScript([assistantReply('Recovered answer')])
      const recovered = await connect()
      expect(recovered.connection.contextId).not.toBe(first.connection.contextId)
      expect(script.calls).toHaveLength(0)
      const followup = message('What did I ask you to remember?')
      await recovered.connection.send({
        message: followup,
        context: await readSessionHistory(input.sessionId, followup.id, recovered.connection.contextId)
      })
      const recoveredAnswer = await savedAnswer(recovered)
      const request = JSON.stringify(script.calls[0].messages.filter((message) => message.role !== 'system'))
      expect(request).toContain('Remember the blue notebook')
      expect(request).toContain('Hello world')
      expect(request).not.toContain('Sibling branch')
      if (missing === 'store') expect(existsSync(path)).toBe(false)
      if (missing === 'conversation') expect(readFileSync(path)).toEqual(emptyStore)
      if (missing === 'corrupt') expect(readFileSync(path, 'utf8')).toBe('corrupted-sqlite-bytes')

      await recovered.connection.close()
      const rebuiltFork = await new AgentSessionForkOperations().fork(input.sessionId, recoveredAnswer.id)
      expect(messages.listSessionMessages(rebuiltFork).items).toHaveLength(4)
      expect(prepareDurableBranch(rebuiltFork)).toMatchObject({
        durableStoreId: contexts.context(recovered.connection.contextId!).durableStoreId,
        nativeThreadId: expect.any(String)
      })
      expect(prepareDurableBranch(rebuiltFork).nativeThreadId).not.toBe(
        contexts.context(recovered.connection.contextId!).nativeThreadId
      )
      input.branchHead = recoveredAnswer.id
      if (damaged) setScript([assistantReply('Still here')])
      const reopened = await connect()
      expect(reopened.connection.contextId).toBe(recovered.connection.contextId)
      if (damaged) {
        expect(contexts.context(reopened.connection.contextId!).durableStoreId).not.toBe(backend.id)
        expect(readFileSync(path)).toEqual(damaged)
      }
      const next = message('Continue after reopening')
      expect(await readSessionHistory(input.sessionId, next.id, reopened.connection.contextId)).toBeUndefined()
      if (damaged) {
        await reopened.connection.send({ message: next })
        await savedAnswer(reopened)
        expect(text(reopened.events)).toContain('Still here')
        expect(readFileSync(path)).toEqual(damaged)
      }
    }
  )

  it('surfaces database diagnostics when replacement store also loses durable_metadata', async () => {
    runtimeDriverRegistry.register(driver)
    const reserved = prepareDurableBranch(input.sessionId)
    const original = await createDurableBackend(reserved.durableStoreId!)
    function damageStore(fileName: string) {
      const path = application.getPath('feature.agents.durable.stores', fileName)
      const db = new DatabaseSync(path)
      try {
        db.exec('DROP TABLE durable_metadata')
      } finally {
        db.close()
      }
      return { path, bytes: readFileSync(path) }
    }

    const damaged = damageStore(original.fileName)
    const idle = await driver.connect(input).catch((error: unknown) => error)
    expect(idle).toBeInstanceOf(NativeContextUnavailableError)
    expect.soft(serializeError(idle)).toMatchObject({
      i18nKey: 'durable_database_failed',
      message: expect.stringContaining(damaged.path),
      cause: expect.stringContaining('no such table: durable_metadata')
    })

    const bind = contexts.bindDurableStore.bind(contexts)
    let replacement: ReturnType<typeof damageStore> | undefined
    const bindings = vi.spyOn(contexts, 'bindDurableStore').mockImplementationOnce((id) => {
      bind(id)
      replacement = damageStore(contexts.durableStore(id).fileName)
    })
    input.headless = false
    const caught = await driver.connect(input).catch((error: unknown) => error)
    expect(caught).toBeInstanceOf(NativeContextUnavailableError)
    expect(bindings).toHaveBeenCalledTimes(1)
    if (!replacement) throw new Error('Expected a replacement store')
    expect(replacement.path).not.toBe(damaged.path)
    expect(readFileSync(damaged.path)).toEqual(damaged.bytes)
    expect(readFileSync(replacement.path)).toEqual(replacement.bytes)
    expect(serializeError(caught)).toMatchObject({
      i18nKey: 'durable_database_failed',
      message: expect.stringContaining(replacement.path),
      cause: expect.stringContaining('no such table: durable_metadata')
    })
  })

  it('preserves the second staged coordinator Follow-up when Pi cold-opens for the first', async () => {
    await selectCoordinator()
    const original = await connect()
    await original.connection.send({ message: message('Previous coordinator turn') })
    const anchor = await savedAnswer(original)
    await original.connection.close()

    const { sessionId } = input
    const stage = (text: string) =>
      messages.saveMessage({
        sessionId,
        coordinatorInput: { followUp: true },
        stageFollowup: true,
        message: { id: uuid(), role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
      })
    const first = stage('First explicit Follow-up')
    const second = stage('Second explicit Follow-up')
    const replyId = uuid()
    expect(messages.getPendingCoordinatorInput(sessionId)?.id).toBe(first.id)

    dbh.db.transaction((tx) => {
      messages.prepareCoordinatorReplayTx(tx, sessionId, first.id)
      messages.saveMessagesTx(tx, {
        sessionId,
        parentId: first.id,
        messages: [{ id: replyId, role: 'assistant', status: 'pending', data: { parts: [] } }]
      })
      messages.claimCoordinatorInputTx(tx, sessionId, first.id, replyId)
    })
    expect(messages.getPendingCoordinatorInput(sessionId)?.id).toBe(second.id)

    driver = new PiDurableRuntimeDriver()
    input.branchHead = anchor.id
    const reopened = await connect()
    expect(reopened.connection.contextId).toBe(original.connection.contextId)
    expect(messages.getSessionMessage(sessionId, second.id).status).toBe('success')
    expect(messages.stagedFollowups(sessionId)).toEqual([{ contextId: null, messageId: second.id }])
    expect(messages.getPendingCoordinatorInput(sessionId)?.id).toBe(second.id)
  })

  it('releases an ordinary unbound staged Follow-up as unsent on cold open', async () => {
    const { sessionId } = input
    const staged = messages.saveMessage({
      sessionId,
      stageFollowup: true,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Unsent Follow-up' }] } }
    })

    await connect()
    expect(messages.getSessionMessage(sessionId, staged.id).status).toBe('paused')
    expect(messages.stagedFollowups(sessionId)).toEqual([])
  })

  it('rebuilds when staged follow-up recovery hits a missing submissions table', async () => {
    runtimeDriverRegistry.register(driver)
    const first = await connect()
    await first.connection.send({ message: message('Remember the green notebook') })
    const answer = await savedAnswer(first)
    const context = contexts.context(first.connection.contextId!)
    const staged = messages.saveMessage({
      sessionId: input.sessionId,
      stageFollowup: true,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'staged followup' }] } }
    })
    messages.bindInputContextTx(dbh.db, input.sessionId, staged.id, context.id)
    await first.connection.close()

    const path = application.getPath(
      'feature.agents.durable.stores',
      contexts.durableStore(context.durableStoreId!).fileName
    )
    const db = new DatabaseSync(path)
    try {
      db.exec('DROP TABLE submissions')
    } finally {
      db.close()
    }

    messages.selectBranch(input.sessionId, answer.id)
    input.branchHead = answer.id
    await expect(driver.connect(input)).rejects.toThrow('Durable store is corrupted or invalid')
    input.headless = false
    setScript([assistantReply('Recovered after missing submissions')])
    const recovered = await connect()
    expect(recovered.connection.contextId).not.toBe(first.connection.contextId)
    expect(messages.stagedFollowups(input.sessionId)).toEqual([])
    expect(messages.listSessionMessages(input.sessionId).items).toContainEqual(
      expect.objectContaining({ id: staged.id, status: 'paused' })
    )
    await recovered.connection.close()
  })

  it('retries releasing a detached staged follow-up on the next open if initial release fails', async () => {
    runtimeDriverRegistry.register(driver)
    const first = await connect()
    await first.connection.send({ message: message('Remember the blue notebook') })
    const answer = await savedAnswer(first)
    const context = contexts.context(first.connection.contextId!)
    const staged = messages.saveMessage({
      sessionId: input.sessionId,
      stageFollowup: true,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'staged followup retry' }] } }
    })
    messages.bindInputContextTx(dbh.db, input.sessionId, staged.id, context.id)
    await first.connection.close()

    const path = application.getPath(
      'feature.agents.durable.stores',
      contexts.durableStore(context.durableStoreId!).fileName
    )
    const db = new DatabaseSync(path)
    try {
      db.exec('DROP TABLE submissions')
    } finally {
      db.close()
    }

    messages.selectBranch(input.sessionId, answer.id)
    input.branchHead = answer.id
    input.headless = false
    vi.spyOn(messages, 'markUserMessageUnsent').mockImplementationOnce(() => {
      throw new Error('Transient DB write failure')
    })
    await expect(connect()).rejects.toThrow('Transient DB write failure')
    expect(contexts.context(context.id).status).toBe('reclaimable')
    expect(messages.stagedFollowups(input.sessionId)).toEqual([{ contextId: context.id, messageId: staged.id }])

    setScript([assistantReply('Recovered on retry')])
    const recovered = await connect()
    expect(recovered.connection.contextId).not.toBe(context.id)
    expect(messages.stagedFollowups(input.sessionId)).toEqual([])
    expect(messages.listSessionMessages(input.sessionId).items).toContainEqual(
      expect.objectContaining({ id: staged.id, status: 'paused' })
    )
    await recovered.connection.close()
  })

  it('releases workspace protection when the durable store cannot be probed', async () => {
    const stores = join(directory, 'feature.agents.durable.stores')
    writeFileSync(stores, 'not a directory')
    const onStartupReleased = vi.fn()
    try {
      await expect(driver.connect({ ...input, onStartupReleased })).rejects.toThrow(
        'Could not access the work session database'
      )
      expect(onStartupReleased).toHaveBeenCalledOnce()
    } finally {
      unlinkSync(stores)
    }
    const retry = await connect()
    await retry.connection.close()
  })

  it('does not detach or rebuild a healthy durable context when main-DB preparation fails with no such table', async () => {
    const first = await connect()
    await first.connection.send({ message: message('Remember the silver notebook') })
    const answer = await savedAnswer(first)
    const healthyContextId = first.connection.contextId!
    await first.connection.close()

    mocks.capture.mockRejectedValueOnce(new Error('no such table: providers'))

    messages.selectBranch(input.sessionId, answer.id)
    input.branchHead = answer.id
    input.headless = false
    const onStartupReleased = vi.fn()
    await expect(driver.connect({ ...input, onStartupReleased })).rejects.toThrow('no such table: providers')
    expect(onStartupReleased).toHaveBeenCalledOnce()
    expect(contexts.context(healthyContextId).status).toBe('active')
  })

  it.each([false, true])('materializes the captured model name for headless=%s', async (headless) => {
    const { buildAgentPrompt } = await vi.importActual<typeof AgentPrompt>('@main/ai/agents/prompt/buildAgentPrompt')
    mocks.prompt.mockImplementation(buildAgentPrompt)
    snapshot.agent.instructions = 'My model is {{model_name}}.'
    snapshot.agent.modelName = 'Agent default'
    snapshot.session.model = 'test::later-selection'
    snapshot.model.name = 'Captured model'
    input.headless = headless

    const current = await connect()
    await current.connection.send({ message: message('Identify your model') })
    await done(current.events)

    expect(script.calls[0].systemPrompt).toContain('My model is Captured model.')
    expect(script.calls[0].systemPrompt).not.toContain('My model is Agent default.')
  })

  it.each([false, true])('creates an Agent with the captured model for headless=%s', async (headless) => {
    sharedHosts()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'test::later-selection',
        providerId: 'test',
        modelId: 'later-selection',
        name: 'Later model',
        capabilities: ['function-call'],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a1'
      })
      .run()
    dbh.db
      .update(agentSessionTable)
      .set({ model: 'test::later-selection' })
      .where(eq(agentSessionTable.id, input.sessionId))
      .run()
    enablePiCreationModel()
    snapshot.agent.configuration = { ...snapshot.agent.configuration, builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT }
    input.headless = headless
    const { buildAgentMcpServers } = await vi.importActual<typeof AgentMcpServers>('../agentMcpServers')
    mocks.mcpServers.mockImplementation((...args: Parameters<typeof buildAgentMcpServers>) => {
      const servers = buildAgentMcpServers(...args)
      return { workspace: servers.workspace }
    })
    const desktop = await DurableDesktopModule.prepareDurableDesktop(input)
    try {
      const tool = desktop.mcp.extension.tools!.find((tool) => tool.name === 'mcp__workspace__create_agent')!
      const args = { name: 'Created Agent', instructions: 'Help with testing.' }
      const thread = runtimeId<'thread'>('root')
      const key = callKeyOf('agent-create')
      const signal = new AbortController().signal
      const grant = await fixtureGate(desktop.approval, thread).authorize(
        { tool: tool.name, args, thread, key, nested: false, signal },
        async () => false,
        (ask) => ask()
      )
      expect(grant).toEqual({ kind: 'granted' })
      const result = await tool.execute(args, { conversationId: thread, taskId: key } as never, {
        ...BACKGROUND_CONTEXT,
        abortSignal: signal
      })
      expect(result.isError).toBe(false)
      expect(result.details).toMatchObject({ ok: true, kind: 'agent', name: 'Created Agent' })
      const created = dbh.db
        .select()
        .from(agentTable)
        .all()
        .find((agent) => agent.name === 'Created Agent')
      expect(created?.model).toBe(modelId)
    } finally {
      await desktop.close()
    }
  })

  it.each([
    { captured: modelId, selected: 'test::selected', expected: modelId },
    { captured: undefined, selected: 'test::selected', expected: 'test::selected' },
    { captured: undefined, selected: null, expected: 'test::agent-default' }
  ] as const)(
    'routes MCP sampling with $expected (captured=$captured, selected=$selected)',
    async ({ captured, selected, expected }) => {
      const { buildAgentMcpServers } = await vi.importActual<typeof AgentMcpServers>('../agentMcpServers')
      const server = mcpServerService.create({
        name: 'Sampling',
        isActive: true
      })
      snapshot.agent.model = 'test::agent-default'
      snapshot.agent.mcps = [server.id]
      snapshot.session.model = selected
      mocks.catalog.mockReturnValue([
        {
          name: 'sample',
          inputSchema: { type: 'object', properties: {} },
          id: 'sample',
          serverId: server.id,
          serverName: server.name,
          type: 'mcp'
        }
      ])
      const servers = buildAgentMcpServers(
        snapshot.session,
        snapshot.agent,
        new Set(),
        new Map([[server.id, server]]),
        null,
        directory,
        [],
        undefined,
        captured
      )
      const client = await connectMcpTestClient(servers[server.id])
      try {
        const result = await client.callTool({ name: 'sample', arguments: {} })
        expect(result.isError).not.toBe(true)
        expect(result.content).toEqual([{ type: 'text', text: `Sampling model: ${expected}` }])
      } finally {
        await client.close()
      }
    }
  )

  function setScript(parts: AssistantMessage[], delay?: number) {
    script = scriptedModel(parts, delay)
  }
  function holdResponse(
    text: string,
    receiveAppend?: (append: (suffix: string) => void) => void,
    receiveReasoning?: (open: (text: string) => void) => void
  ) {
    const fallback = script.model
    let finish!: () => void
    let started = false
    script.model = (model, context, options) => {
      if (started) return fallback(model, context, options)
      started = true
      const stream = createAssistantMessageEventStream()
      const message = { ...assistantReply(text), model: model.id, api: model.api, provider: model.provider }
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: message })
      receiveAppend?.((suffix) => {
        const part = message.content[0]
        if (part.type !== 'text') throw new Error('Expected streaming text')
        message.content = [{ ...part, text: part.text + suffix }]
        stream.push({ type: 'text_delta', contentIndex: 0, delta: suffix, partial: message })
      })
      receiveReasoning?.((thinking) => {
        const contentIndex = message.content.length
        message.content = [...message.content, { type: 'thinking', thinking }]
        stream.push({ type: 'thinking_delta', contentIndex, delta: thinking, partial: message })
      })
      const abort = () => {
        message.stopReason = 'aborted'
        stream.push({ type: 'error', reason: 'aborted', error: message })
        stream.end(message)
      }
      options?.signal?.addEventListener('abort', abort, { once: true })
      finish = () => {
        options?.signal?.removeEventListener('abort', abort)
        stream.push({ type: 'done', reason: 'stop', message })
        stream.end(message)
      }
      return stream
    }
    return () => finish()
  }
  function enablePiCreationModel() {
    // A created Agent runs on Pi Durable, so the captured model must be one it can route.
    dbh.db
      .update(userProviderTable)
      .set({
        isEnabled: true,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://openai.test/v1' } },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
      .where(eq(userProviderTable.providerId, 'test'))
      .run()
    dbh.db
      .update(userModelTable)
      .set({ endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })
      .where(eq(userModelTable.id, modelId))
      .run()
  }

  function sharedHosts(contextWindow = MODEL.contextWindow) {
    dbh.db.insert(userProviderTable).values({ providerId: 'test', name: 'Test', isEnabled: true, orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: modelId,
        providerId: 'test',
        modelId: 'test-model',
        name: 'Test',
        capabilities: ['function-call'],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0'
      })
      .run()
    dbh.db.update(agentTable).set({ model: modelId }).where(eq(agentTable.id, input.agentId)).run()
    mocks.capture.mockImplementation(async (nextSession: string) => ({
      ...snapshot,
      // Object spread materializes the getter. Recompute after role and automation changes.
      builtinMcp: builtinMcpContext(snapshot.agent, [], {
        sourceChannel: snapshot.linkedChannel,
        channels: [],
        allowAnyOwnedChannel: false
      }),
      session: agentSessionService.getById(nextSession)
    }))
    mocks.binding.mockImplementation(async (next: AgentRuntimeConnectInput, _provider, _model, _usage, shared) => {
      const model = { ...MODEL, contextWindow, provider: next.sessionId }
      if (!shared) return createTestBinding({ model, stream: (m, c, o) => script.model(m, c, o) })
      shared.registerProvider(model.provider, {
        api: model.api,
        apiKey: 'fixture',
        baseUrl: model.baseUrl,
        models: [model],
        streamSimple: (m, c, o) => script.model(m, c, o)
      })
      return { modelRuntime: shared, model: shared.getModel(model.provider, model.id)! }
    })
    runtimeDriverRegistry.register(driver)
  }
  async function savedAnswer(current: Awaited<ReturnType<typeof connect>>, timeout?: number, replyId = uuid()) {
    await done(current.events, timeout)
    const complete = current.events.findLast((event) => event.type === 'turn-complete')!
    if (complete.type !== 'turn-complete' || !complete.forkAnchor) throw new Error('Missing committed checkpoint')
    return messages.saveMessage({
      sessionId: input.sessionId,
      nativeContextId: current.connection.contextId,
      nativeThreadId: current.handle.thread.id,
      runtimeAnchor: complete.forkAnchor,
      message: {
        id: replyId,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: text(current.events) }] }
      }
    })
  }

  async function editInput(
    messageId: string,
    replacement: string,
    fail?: 'close' | 'commit' | 'cancel',
    closeSource?: () => Promise<void>
  ) {
    const target = { messageId, version: messages.readEditSnapshotTx(dbh.db, input.sessionId, messageId).version }
    const operations = new AgentSessionForkOperations()
    return operations.edit(
      input.sessionId,
      target,
      async () => {
        if (fail === 'close') throw new Error('close failed')
        if (fail === 'cancel') void operations.cancel(input.sessionId)
        if (closeSource) return closeSource()
        for (const connection of connections) await connection.close()
      },
      (tx, nativeId, contextId) => {
        const [row] = messages.saveMessagesTx(tx, {
          sessionId: input.sessionId,
          messages: [{ role: 'user', status: 'success', data: { parts: [{ type: 'text', text: replacement }] } }]
        })
        const reserved = reserveDurableBranchTx(tx, input.sessionId, row.id, nativeId, contextId)
        if (contextId) messages.stampMessageContextTx(tx, input.sessionId, [row.id], reserved.id)
        if (fail === 'commit') throw new Error('product commit failed')
        return row
      }
    )
  }

  it('defers while a peer is open and restores its longer inherited prefix after sweep', async () => {
    sharedHosts()
    const source = await connect()
    const sourceId = input.sessionId
    await source.connection.send({ message: message('shared prefix') })
    await savedAnswer(source)
    const old = message('fork-only boundary')
    source.events.length = 0
    setScript([assistantReply('fork-only answer')])
    await source.connection.send({ message: old })
    const answer = await savedAnswer(source)
    const forkId = await new AgentSessionForkOperations().fork(sourceId, answer.id)
    source.events.length = 0
    setScript([assistantReply('unclaimed tail')])
    await source.connection.send({ message: message('unclaimed suffix') })
    await savedAnswer(source)
    const storeId = contexts.context(source.connection.contextId!).durableStoreId!
    const file = () => application.getPath('feature.agents.durable.stores', contexts.durableStore(storeId).fileName)
    const original = file()
    input = { ...input, sessionId: forkId }
    const peer = await connect()
    input = { ...input, sessionId: sourceId }
    await editInput(old.id, 'short replacement', undefined, () => source.connection.close())
    expect(file()).toBe(original)
    input = { ...input, sessionId: forkId }
    setScript([assistantReply('live peer answer')])
    await peer.connection.send({ message: message('live peer input') })
    await savedAnswer(peer)
    await peer.connection.close()
    dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, forkId)).run()
    expect(contexts.readDurableStoreRetentionTx(dbh.db, storeId).contexts).toContainEqual(
      expect.objectContaining({ sessionId: forkId, sessionDeleted: true })
    )
    expect((await sweepAgentOrphans()).removed).not.toContain(original)
    expect(file()).not.toBe(original)
    expect(existsSync(original)).toBe(false)
    expect(readFileSync(file()).includes('unclaimed suffix')).toBe(false)
    dbh.db.update(agentSessionTable).set({ deletedAt: null }).where(eq(agentSessionTable.id, forkId)).run()
    const resumed = await connect()
    setScript([assistantReply('restored')])
    await resumed.connection.send({ message: message('resume peer') })
    await savedAnswer(resumed)
    const history = JSON.stringify(script.calls[0].messages)
    expect(history).toContain('fork-only answer')
    expect(history).toContain('live peer answer')
    expect(history).not.toContain('unclaimed suffix')
  })

  it('keeps a committed edit after copy failure, retries and reclaims the compacted file on purge', async () => {
    sharedHosts()
    const source = await connect()
    await source.connection.send({ message: message('prefix') })
    await savedAnswer(source)
    source.events.length = 0
    const old = message('discard')
    await source.connection.send({ message: old })
    await savedAnswer(source)
    const storeId = contexts.context(source.connection.contextId!).durableStoreId!
    const original = contexts.durableStore(storeId).fileName
    const failure = vi.spyOn(driver, 'compactDurableBackend').mockRejectedValueOnce(new Error('copy failed'))
    const replacement = await editInput(old.id, 'new input')
    expect(failure).toHaveBeenCalledOnce()
    failure.mockRestore()
    expect(messages.getSessionMessage(input.sessionId, replacement.id).id).toBe(replacement.id)
    expect(contexts.durableStore(storeId).fileName).toBe(original)
    await sweepAgentOrphans()
    const name = contexts.durableStore(storeId).fileName
    expect(name).not.toBe(original)
    const path = application.getPath('feature.agents.durable.stores', name)
    expect(existsSync(path)).toBe(true)
    for (const suffix of ['-wal', '-shm', '-journal']) expect(existsSync(path + suffix)).toBe(false)
    await sweepAgentOrphans()
    expect(contexts.durableStore(storeId).fileName).toBe(name)
    for (const suffix of ['-wal', '-shm', '-journal']) expect(existsSync(path + suffix)).toBe(false)
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, input.sessionId)).run()
    expect((await sweepAgentOrphans()).removed).toContain(path)
    expect(existsSync(path)).toBe(false)
    expect(() => contexts.durableStore(storeId)).toThrow()
  })

  it('blocks compaction during pause, publication and shutdown', async () => {
    const service = new AgentSessionRuntimeService()
    const hold = service.pause('backup')
    expect(service.canCompactDurableStore()).toBe(false)
    hold.dispose()
    expect(service.canCompactDurableStore()).toBe(true)
    const publication = service['forks'].fork(input.sessionId, uuid())
    expect(service.canCompactDurableStore()).toBe(false)
    await expect(publication).rejects.toThrow()
    expect(service.canCompactDurableStore()).toBe(true)
    MockApplicationUtils.setService('AiStreamManager', { abort: vi.fn() })
    onTestFinished(() => MockApplicationUtils.resetServices())
    await service['onStop']()
    expect(service.canCompactDurableStore()).toBe(false)
  })

  async function compactWithOrphan(contextId: string) {
    const id = contexts.context(contextId).durableStoreId!
    const before = contexts.durableStore(id)
    const native = createSession(await openDurableStorage(before))
    try {
      await native.commit((tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }), BACKGROUND_CONTEXT)
    } finally {
      await native.close(BACKGROUND_CONTEXT)
    }
    const claim = contexts.context(contextId)
    if (claim.parentContextId) {
      // Native subagents lack the product marker required for a verified rebuild.
      await driver.compactDurableBackend(id)
      expect(contexts.durableStore(id).fileName).toBe(before.fileName)
      const marked = createSession(await openDurableStorage(before))
      try {
        const identity = await durableContextIdentity()
        await marked.commit(async (tx) => {
          ;(await tx.doc(identity, Number(claim.nativeThreadId) as ConversationId)).contextId = contextId
        }, BACKGROUND_CONTEXT)
      } finally {
        await marked.close(BACKGROUND_CONTEXT)
      }
    }
    await driver.compactDurableBackend(id)
    expect(contexts.durableStore(id).fileName).not.toBe(before.fileName)
  }

  it('preserves an uncheckpointed failed submission and its original outcome across rebuild', async () => {
    sharedHosts()
    const source = await connect()
    await source.connection.send({ message: message('prefix') })
    await savedAnswer(source)
    const complete = source.events.findLast((event) => event.type === 'turn-complete')!
    if (complete.type !== 'turn-complete' || !complete.forkAnchor) throw new Error('Missing checkpoint')
    const checkpoint = complete.forkAnchor.checkpoint
    source.events.length = 0
    const failed = message('failed after checkpoint')
    script = respondingModel(() => ({ ...assistantReply([], 'error'), errorMessage: '429: CONCURRENCY_LIMITED' }))
    await source.connection.send({ message: failed })
    await done(source.events)
    const id = source.connection.contextId!
    await source.connection.close()
    const lookup = () => lookupNativeInput(input.sessionId, id, failed.id)
    const receipt = await lookup()
    expect(receipt).toMatchObject({ status: 'confirmed', value: { found: true, input: { outcome: 'failed' } } })
    const storeId = contexts.context(id).durableStoreId!
    const fork = await driver.fork({
      sourceSessionId: input.sessionId,
      sourceBackendId: storeId,
      checkpoint,
      checkpoints: [checkpoint],
      targetSessionId: uuid(),
      targetCwd: directory,
      artifactDirectory: directory,
      signal: new AbortController().signal
    })
    const next = message('replacement')
    application.get('DbService').withWriteTx((tx) => {
      const reserved = reserveDurableBranchTx(tx, input.sessionId, next.id, fork.resumeToken, fork.contextId)
      messages.stampMessageContextTx(tx, input.sessionId, [next.id], reserved.id)
    })
    const claim = contexts.readDurableStoreRetentionTx(dbh.db, storeId).contexts.find((row) => row.id === id)!
    expect(claim.isSelectableHead).toBe(false)
    expect(claim.survivingInputs.map((row) => row.messageId)).toContain(failed.id)
    await compactWithOrphan(id)
    expect(await lookup()).toEqual(receipt)
  })

  // Editing the first input must neither recover its original prompt nor guess a numeric native identity.
  it('edits the first input into a fresh durable context and survives reopening', async () => {
    sharedHosts()
    const parent = await connect()
    const old = message('original first input')
    await parent.connection.send({ message: old })
    await savedAnswer(parent)
    const original = contexts.context(parent.connection.contextId!)
    writeFileSync(join(directory, 'keep.txt'), 'current files')
    const calls = script.calls.length
    const edited = await editInput(old.id, 'replacement first input')
    const target = prepareDurableBranch(input.sessionId, edited.id)
    expect(target.durableStoreId).not.toBe(original.durableStoreId)
    expect(target.nativeThreadId).toBeNull()
    expect(messages.readEditSnapshotTx(dbh.db, input.sessionId, edited.id).user.data.nativeSessionId).toBeUndefined()
    expect(script.calls).toHaveLength(calls)
    expect(messages.listSessionMessages(input.sessionId).items.map((row) => row.id)).toEqual([edited.id])
    expect(() => messages.getSessionMessage(input.sessionId, old.id)).toThrow()
    input = { ...input, branchHead: edited.id }
    const fresh = await connect()
    expect(fresh.connection.contextId).toBe(target.id)
    setScript([assistantReply('replacement answer')])
    await fresh.connection.send({ message: edited })
    const answer = await savedAnswer(fresh)
    expect(JSON.stringify(script.calls[0].messages)).toContain('replacement first input')
    expect(JSON.stringify(script.calls[0].messages)).not.toContain('original first input')
    expect(readFileSync(join(directory, 'keep.txt'), 'utf8')).toBe('current files')
    await fresh.connection.close()
    input = { ...input, branchHead: answer.id }
    const reopened = await connect()
    expect(reopened.connection.contextId).toBe(target.id)
    expect(reopened.handle.thread.id).toBe(fresh.handle.thread.id)
    setScript([assistantReply('continued replacement')])
    await reopened.connection.send({ message: message('continue edited context') })
    await savedAnswer(reopened)
    expect(JSON.stringify(script.calls[0].messages)).toContain('replacement first input')
    expect(JSON.stringify(script.calls[0].messages)).not.toContain('original first input')
  })

  // A second edit must use the first edit's remapped prefix without changing shared product rows.
  it('replaces a committed tail repeatedly and reopens only the edited context', async () => {
    sharedHosts()
    const parent = await connect()
    await parent.connection.send({ message: message('shared first input') })
    const shared = await savedAnswer(parent)
    const original = contexts.context(parent.connection.contextId!)
    const old = message('original later question')
    parent.events.length = 0
    setScript([assistantReply('original later answer')])
    await parent.connection.send({ message: old })
    await savedAnswer(parent)
    const before = messages.getSessionMessage(input.sessionId, shared.id)
    const edited = await editInput(old.id, 'edited later question')
    input = { ...input, branchHead: edited.id }
    const first = await connect()
    const firstContext = contexts.context(first.connection.contextId!)
    expect(firstContext.durableStoreId).toBe(original.durableStoreId)
    expect(first.handle.thread.id).not.toBe(original.nativeThreadId)
    setScript([assistantReply('edited later answer')])
    await first.connection.send({ message: edited })
    await savedAnswer(first)
    expect(JSON.stringify(script.calls[0].messages)).toContain('shared first input')
    expect(JSON.stringify(script.calls[0].messages)).not.toContain('original later question')
    expect(JSON.stringify(script.calls[0].messages)).not.toContain('original later answer')
    const repeated = await editInput(edited.id, 'second edited question')
    input = { ...input, branchHead: repeated.id }
    const second = await connect()
    expect(second.handle.thread.id).not.toBe(first.handle.thread.id)
    setScript([assistantReply('second edited answer')])
    await second.connection.send({ message: repeated })
    const final = await savedAnswer(second)
    expect(JSON.stringify(script.calls[0].messages)).not.toContain('edited later question')
    expect(messages.getSessionMessage(input.sessionId, shared.id)).toEqual(before)
    const calls = script.calls.length
    const fork = await new AgentSessionForkOperations().fork(input.sessionId, final.id)
    expect(messages.listSessionMessages(fork).items).toHaveLength(4)
    expect(script.calls).toHaveLength(calls)
    const forkedShared = messages
      .listSessionMessages(fork)
      .items.filter((row) => row.role === 'assistant')
      .at(-1)!
    const grandchild = await new AgentSessionForkOperations().fork(fork, forkedShared.id)
    expect(messages.listSessionMessages(grandchild).items).toHaveLength(2)
    expect(prepareDurableBranch(grandchild)).toMatchObject({
      durableStoreId: original.durableStoreId,
      nativeThreadId: expect.any(String)
    })
    expect(prepareDurableBranch(grandchild).nativeThreadId).not.toBe(prepareDurableBranch(fork).nativeThreadId)
    expect(script.calls).toHaveLength(calls)
    await second.connection.close()
    expect(() => messages.getSessionMessage(input.sessionId, old.id)).toThrow()
    expect(() => messages.getSessionMessage(input.sessionId, edited.id)).toThrow()
    input = { ...input, branchHead: final.id }
    const reopened = await connect()
    expect(reopened.handle.thread.id).toBe(second.handle.thread.id)
    setScript([assistantReply('edited branch continued')])
    await reopened.connection.send({ message: message('continue edited context') })
    await savedAnswer(reopened)
    expect(JSON.stringify(script.calls[0].messages)).not.toContain('original later question')
    expect(JSON.stringify(script.calls[0].messages)).toContain('second edited question')
  })

  // Prepared native forks must stay inert when close, publication, or receipt delivery fails.
  it.each(['close', 'commit', 'receipt', 'cancel'] as const)(
    'keeps the original durable branch after failed edit: %s',
    async (fail) => {
      sharedHosts()
      const parent = await connect()
      const initial = message('shared failure boundary')
      await parent.connection.send({ message: initial })
      await savedAnswer(parent)
      const old = message('original failure input')
      parent.events.length = 0
      await parent.connection.send({ message: old })
      const answer = await savedAnswer(parent)
      const other = messages.saveMessage({
        sessionId: input.sessionId,
        parentId: messages.readEditSnapshotTx(dbh.db, input.sessionId, initial.id).user.parentId!,
        message: { role: 'user', data: { parts: [] } }
      })
      const collision = contexts.reserveBranchTx(dbh.db, {
        sessionId: input.sessionId,
        runtimeKind: 'pi-durable',
        durableStoreId: allocateDurableBackendTx(dbh.db).id,
        handoffCutoffMessageId: other.id,
        nativeThreadId: '2'
      })
      contexts.activateContext(collision.id, '2', { supersedeSession: false })
      messages.selectBranch(input.sessionId, answer.id)
      const before = messages.listSessionMessages(input.sessionId).items
      if (fail === 'receipt') {
        const runtime = parent.connection['runtime']!
        const commit = runtime.durable.commit.bind(runtime.durable)
        vi.spyOn(runtime.durable, 'commit').mockImplementationOnce(async (...args) => {
          await commit(...args)
          throw new Error('receipt lost')
        })
      }
      await expect(editInput(old.id, 'unpublished replacement', fail === 'receipt' ? undefined : fail)).rejects.toThrow(
        fail === 'receipt'
          ? 'receipt lost'
          : fail === 'close'
            ? 'close failed'
            : fail === 'cancel'
              ? 'cancelled'
              : 'product commit failed'
      )
      expect(messages.listSessionMessages(input.sessionId).items).toEqual(before)
      const records = await readForkResources()
      expect(records).toHaveLength(1)
      expect(records[0].nativeDisposition).toBe('retained')
      const prepared = records[0].nativePreparations![0]
      expect(contexts.roots(prepared.backendId).some((context) => context.id === prepared.contextId)).toBe(false)
      const calls = script.calls.length
      await new AgentSessionForkOperations().recover()
      expect(script.calls).toHaveLength(calls)
      for (const connection of connections) await connection.close()
      const store = contexts.durableStore(prepared.backendId)
      await driver.compactDurableBackend(store.id)
      const rebuilt = contexts.durableStore(store.id)
      expect(rebuilt.fileName).not.toBe(store.fileName)
      const storage = await openDurableStorage(rebuilt)
      try {
        expect(
          (await storage.scanConversations({}, 256, undefined, BACKGROUND_CONTEXT)).items.map((row) => String(row.id))
        ).toEqual([parent.handle.thread.id])
      } finally {
        await storage.close(BACKGROUND_CONTEXT)
      }
      input = { ...input, branchHead: answer.id }
      const reopened = await connect()
      setScript([assistantReply('original survived edit failure')])
      await reopened.connection.send({ message: message('continue after failure') })
      await savedAnswer(reopened)
      expect(text(reopened.events)).toContain('original survived edit failure')
    }
  )

  it('forks a committed prefix in the shared owner and survives source deletion and a cold reopen', async () => {
    sharedHosts()
    const sourceId = input.sessionId
    const parent = await connect()
    await parent.connection.send({ message: message('remember original') })
    const answer = await savedAnswer(parent)
    const forkId = await new AgentSessionForkOperations().fork(sourceId, answer.id)
    const forkContext = prepareDurableBranch(forkId)
    expect(forkContext.durableStoreId).toBe(prepareDurableBranch(sourceId).durableStoreId)
    expect(forkContext.nativeThreadId).not.toBe(parent.handle.thread.id)
    const runtime = parent.connection['runtime']!
    setScript([assistantReply('later source answer')])
    parent.events.length = 0
    await parent.connection.send({ message: message('source only later') })
    await done(parent.events)
    input = { ...input, sessionId: forkId }
    const child = await connect()
    expect(child.connection['runtime']).toBe(runtime)
    const inherited = await runtime.durable.commit(
      async (tx) =>
        (
          await tx.scanEntries(
            { conversationId: Number(child.handle.thread.id) as ConversationId, order: 'ascending' },
            256
          )
        ).items,
      BACKGROUND_CONTEXT
    )
    expect(JSON.stringify(inherited)).toContain('remember original')
    expect(JSON.stringify(inherited)).not.toContain('source only later')
    setScript([assistantReply('fork independent answer')])
    await parent.connection.close()
    await child.connection.send({ message: message('fork followup') })
    await done(child.events)
    expect(text(child.events)).toContain('fork independent answer')
    expect(child.events.filter((event) => event.type === 'error')).toEqual([])
    await child.connection.close()
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, sourceId)).run()
    const reopened = await connect()
    expect(reopened.connection['runtime']).not.toBe(runtime)
    setScript([assistantReply('surviving fork answer')])
    await reopened.connection.send({ message: message('after source purge') })
    await done(reopened.events)
    expect(text(reopened.events)).toContain('surviving fork answer')
    const older = messages.listSessionMessages(forkId).items.find((row) => row.role === 'assistant')!
    const secondFork = await new AgentSessionForkOperations().fork(forkId, older.id)
    expect(prepareDurableBranch(secondFork).durableStoreId).toBe(forkContext.durableStoreId)
    expect(reopened.events.filter((event) => event.type === 'error')).toEqual([])
  })

  it('opens a surviving fork when its deleted source left a finished child in a legacy store', async () => {
    sharedHosts()
    const sourceId = input.sessionId
    setScript([
      assistantReply(
        [subagentCall('spawn', { description: 'research', prompt: 'child work', background: false, fork: false })],
        'toolUse'
      ),
      assistantReply('finished child'),
      assistantReply('finished parent')
    ])
    const parent = await connect()
    await parent.connection.send({ message: message('delegate') })
    const answer = await savedAnswer(parent, CHILD_WAIT.timeout)
    const root = contexts.context(parent.connection.contextId!)
    expect(contexts.children(root.id)).toHaveLength(1)
    const forkId = await new AgentSessionForkOperations().fork(sourceId, answer.id)
    await parent.connection.close()
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, sourceId)).run()
    const { recoveryIndex } = await import('@cherrystudio/agent-runtime-pi-durable')
    const native = createSession(await openDurableStorage(contexts.durableStore(root.durableStoreId!)))
    try {
      await native.commit(async (tx) => {
        Object.assign(await tx.doc(recoveryIndex), { initialized: false, behavior: {}, archives: {} })
      }, BACKGROUND_CONTEXT)
    } finally {
      await native.close(BACKGROUND_CONTEXT)
    }
    input = { ...input, sessionId: forkId }
    setScript([assistantReply('surviving fork answer')])
    const reopened = await connect()
    await reopened.connection.send({ message: message('continue fork') })
    await done(reopened.events)
    expect(text(reopened.events)).toContain('surviving fork answer')
  })

  it('routes concurrent roots to their own workspace, approval channel and model registration', async () => {
    sharedHosts()
    const sourceId = input.sessionId
    const workspace = join(application.getPath('feature.agents.system_workspaces'), 'source-workspace')
    mkdirSync(workspace)
    writeFileSync(join(workspace, 'AGENTS.md'), 'Parent instructions only')
    const workspaceId = snapshot.session.workspace.id
    dbh.db
      .update(agentWorkspaceTable)
      .set({ path: workspace, type: 'system' })
      .where(eq(agentWorkspaceTable.id, workspaceId))
      .run()
    snapshot.agent.configuration = { permission_mode: 'default' }
    const parent = await connect()
    await parent.connection.send({ message: message('initial boundary') })
    const answer = await savedAnswer(parent)
    const forkId = await new AgentSessionForkOperations().fork(sourceId, answer.id)
    const forkWorkspace = agentSessionService.getById(forkId).workspace.path
    writeFileSync(join(forkWorkspace, 'AGENTS.md'), 'Fork instructions only')
    input = { ...input, sessionId: forkId }
    const child = await connect()
    expect(child.connection['runtime']).toBe(parent.connection['runtime'])
    script = respondingModel((call) =>
      call.messages.some((item) => item.role === 'toolResult')
        ? assistantReply('write complete')
        : assistantReply(
            [toolCallPart('write-own', 'write', { path: 'ownership.txt', content: call.model.provider })],
            'toolUse'
          )
    )
    parent.events.length = 0
    await Promise.all([
      parent.connection.send({
        message: messages.saveMessage({
          sessionId: sourceId,
          message: { id: uuid(), role: 'user', data: { parts: [{ type: 'text', text: 'write parent' }] } }
        })
      }),
      child.connection.send({ message: message('write fork') })
    ])
    const approvals = (events: AgentRuntimeEvent[]) => events.filter((event) => event.type === 'tool-approval-request')
    await expect.poll(() => approvals(parent.events).length + approvals(child.events).length, APPROVAL_WAIT).toBe(2)
    const parentPrompt = script.calls.find((call) => call.model.provider === sourceId)?.systemPrompt
    const forkPrompt = script.calls.find((call) => call.model.provider === forkId)?.systemPrompt
    expect(parentPrompt).toContain('Parent instructions only')
    expect(parentPrompt).not.toContain('Fork instructions only')
    expect(forkPrompt).toContain('Fork instructions only')
    expect(forkPrompt).not.toContain('Parent instructions only')
    expect(approvals(parent.events)).toHaveLength(1)
    expect(approvals(child.events)).toHaveLength(1)
    expect(approvals(parent.events)[0].request.approvalId).not.toBe(approvals(child.events)[0].request.approvalId)
    toolApprovalRegistry.dispatch(approvals(parent.events)[0].request.approvalId, { approved: true })
    await done(parent.events)
    expect(existsSync(join(forkWorkspace, 'ownership.txt'))).toBe(false)
    expect(readFileSync(join(workspace, 'ownership.txt'), 'utf8')).toBe(sourceId)
    toolApprovalRegistry.dispatch(approvals(child.events)[0].request.approvalId, { approved: true })
    await done(child.events)
    expect(readFileSync(join(forkWorkspace, 'ownership.txt'), 'utf8')).toBe(forkId)
    expect([...parent.events, ...child.events].filter((event) => event.type === 'error')).toEqual([])
  })

  it('forks history spanning stores whose native conversation IDs are equal', async () => {
    sharedHosts()
    const first = await connect()
    await first.connection.send({ message: message('old context input') })
    await savedAnswer(first)
    const old = contexts.context(first.connection.contextId!)
    await first.connection.close()
    const nextInput = message('new context input')
    const next = application.get('DbService').withWriteTx((tx) =>
      contexts.reserveBranchTx(tx, {
        sessionId: input.sessionId,
        runtimeKind: 'pi-durable',
        durableStoreId: allocateDurableBackendTx(tx).id,
        handoffCutoffMessageId: nextInput.id,
        handoffStatus: 'pending'
      })
    )
    input = { ...input, branchHead: nextInput.id }
    const current = await connect()
    await current.connection.send({ message: nextInput })
    const answer = await savedAnswer(current)
    expect(current.handle.thread.id).toBe(old.nativeThreadId)
    expect(next.durableStoreId).not.toBe(old.durableStoreId)
    const calls = script.calls.length
    const fork = await new AgentSessionForkOperations().fork(input.sessionId, answer.id)
    expect(messages.listSessionMessages(fork).items).toHaveLength(4)
    expect(contexts.roots(old.durableStoreId!).some((context) => context.sessionId === fork)).toBe(true)
    expect(contexts.roots(next.durableStoreId!).some((context) => context.sessionId === fork)).toBe(true)
    expect(script.calls).toHaveLength(calls)
  })

  it('reconciles a cold native fork without resuming work or losing historical configuration', async () => {
    sharedHosts()
    const parent = await connect()
    await parent.connection.send({ message: message('checkpoint') })
    const answer = await savedAnswer(parent)
    const checkpoint = parent.events.findLast((event) => event.type === 'turn-complete')!
    if (checkpoint.type !== 'turn-complete') throw new Error('Missing completion')
    await parent.connection['runtime']!.durable.commit(
      (tx) =>
        configure(tx, Number(parent.handle.thread.id) as ConversationId, { instructions: 'future configuration' }),
      BACKGROUND_CONTEXT
    )
    await parent.connection.close()
    const request = {
      sourceSessionId: input.sessionId,
      sourceBackendId: prepareDurableBranch(input.sessionId).durableStoreId!,
      checkpoint: checkpoint.forkAnchor!.checkpoint,
      checkpoints: [checkpoint.forkAnchor!.checkpoint],
      targetSessionId: uuid(),
      targetCwd: directory,
      artifactDirectory: directory,
      signal: new AbortController().signal
    }
    const calls = script.calls.length
    const [first, repeated] = await Promise.all([driver.fork(request), driver.fork(request)])
    expect(repeated.resumeToken).toBe(first.resumeToken)
    expect(script.calls).toHaveLength(calls)
    const native = createSession(await openDurableStorage(contexts.durableStore(request.sourceBackendId)))
    try {
      expect(
        (await native.snapshot(AgentDoc, Number(first.resumeToken) as ConversationId, BACKGROUND_CONTEXT))?.instructions
      ).not.toBe('future configuration')
    } finally {
      await native.close(BACKGROUND_CONTEXT)
    }
    await expect(driver.fork({ ...request, sourceBackendId: uuid() })).rejects.toThrow('unsupported_checkpoint')
    const forkId = await new AgentSessionForkOperations().fork(input.sessionId, answer.id)
    input = { ...input, sessionId: forkId }
    const fork = await connect()
    const agent = await fork.connection['runtime']!.durable.commit(
      async (tx) => ({ ...(await tx.doc(AgentDoc, Number(fork.handle.thread.id) as ConversationId)) }),
      BACKGROUND_CONTEXT
    )
    expect(agent.cwd).toBe(directory)
  })

  it('recovers an uncertain native commit and serializes final close against a new access', async () => {
    sharedHosts()
    const parent = await connect()
    await parent.connection.send({ message: message('fork boundary') })
    await savedAnswer(parent)
    const complete = parent.events.findLast((event) => event.type === 'turn-complete')!
    if (complete.type !== 'turn-complete') throw new Error('Missing completion')
    const checkpoint = complete.forkAnchor!.checkpoint
    const request = {
      sourceSessionId: input.sessionId,
      sourceBackendId: prepareDurableBranch(input.sessionId).durableStoreId!,
      checkpoint,
      checkpoints: [checkpoint],
      targetSessionId: uuid(),
      targetCwd: directory,
      artifactDirectory: directory,
      signal: new AbortController().signal
    }
    const runtime = parent.connection['runtime']!
    const commit = runtime.durable.commit.bind(runtime.durable)
    vi.spyOn(runtime.durable, 'commit').mockImplementationOnce(async (...args) => {
      await commit(...args)
      throw new Error('native receipt lost')
    })
    await expect(driver.fork(request)).rejects.toThrow('native receipt lost')
    const recovered = await driver.fork(request)
    expect((await driver.fork(request)).resumeToken).toBe(recovered.resumeToken)
    const cancelled = new AbortController()
    cancelled.abort(new Error('cancelled fork'))
    await expect(driver.fork({ ...request, targetSessionId: uuid(), signal: cancelled.signal })).rejects.toThrow(
      'cancelled fork'
    )
    const closing = parent.connection.close()
    const opening = connect()
    await closing
    const next = await opening
    expect(next.connection['runtime']).not.toBe(runtime)
    setScript([assistantReply('after close race')])
    await next.connection.send({ message: message('new owner') })
    await done(next.events)
    expect(text(next.events)).toContain('after close race')
    expect(next.events.filter((event) => event.type === 'error')).toEqual([])
  })

  it('uses the next request settings when an idle root only has a stale recovery hint', async () => {
    sharedHosts()
    input = { ...input, reasoningEffort: 'high', fastMode: true }
    const initial = await connect()
    await initial.connection.send({ message: message('old settings') })
    await done(initial.events)
    const root = contexts.context(initial.connection.contextId!)
    await initial.connection.close()
    const { recoveryIndex } = await import('@cherrystudio/agent-runtime-pi-durable')
    const native = createSession(await openDurableStorage(contexts.durableStore(root.durableStoreId!)))
    try {
      await native.commit(async (tx) => {
        ;(await tx.doc(recoveryIndex)).behavior[root.nativeThreadId!] = true
      }, BACKGROUND_CONTEXT)
    } finally {
      await native.close(BACKGROUND_CONTEXT)
    }

    const binding = mocks.binding.getMockImplementation()!
    mocks.binding.mockImplementation(async (...args: Parameters<typeof binding>) => {
      const request = args[0]
      script = respondingModel(() => assistantReply(`${request.reasoningEffort}/${request.fastMode}`))
      return binding(...args)
    })
    input = { ...input, reasoningEffort: 'low', fastMode: false }
    const current = await connect()
    await current.connection.send({ message: message('new settings') })
    await done(current.events)
    expect(text(current.events)).toContain('low/false')
  })

  async function recoveredSecondaryRoot() {
    sharedHosts()
    const user = message('B')
    const root = prepareDurableBranch(input.sessionId, user.id)
    input = { ...input, branchHead: user.id, reasoningEffort: 'default', serviceTier: 'standard' }
    const connection = await driver.connect(input)
    connections.push(connection)
    const sibling = messages.saveMessage({
      sessionId: input.sessionId,
      parentId: messages.readEditSnapshotTx(dbh.db, input.sessionId, user.id).user.parentId!,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'A' }] } }
    })
    contexts.reserveBranchTx(dbh.db, {
      sessionId: input.sessionId,
      runtimeKind: 'pi-durable',
      durableStoreId: root.durableStoreId!,
      handoffCutoffMessageId: sibling.id
    })
    messages.selectBranch(input.sessionId, sibling.id)
    BaseService.resetInstances()
    const service = new AgentSessionRuntimeService()
    await service._doInit()
    runtimeDriverRegistry.register(driver)
    const iterators = vi.spyOn(connection.events, Symbol.asyncIterator)
    service.adoptDurableConnection(input, root, connection)
    return { user, sibling, root, connection, service, iterators }
  }

  it('keeps the active scoped topic, decision and stop target after selecting a recovered root', async () => {
    const { user, root, connection, service } = await recoveredSecondaryRoot()
    const { sessionId } = input
    const topic = `agent-session:${sessionId}/context/${root.id}`
    const assistant = messages.saveMessage({
      sessionId,
      parentId: user.id,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    messages.linkReply(sessionId, [user.id], assistant.id)
    const launched = Promise.withResolvers<StartRuntimeTurnInput>()
    const decisions: string[] = []
    MockApplicationUtils.setService('AiStreamManager', {
      startRuntimeTurn: (start: StartRuntimeTurnInput) => launched.resolve(start),
      resolveToolApproval: (topicId: string) => decisions.push(topicId),
      drainRuntimeReply: async () => {},
      pauseRuntimeTurn: () => {}
    })
    try {
      connection.events.push({
        type: 'autonomous-turn-state',
        state: 'started',
        origin: { kind: 'background-work' },
        recoveredInputId: user.id
      })
      const turn = await launched.promise
      expect(turn.topicId).toBe(topic)
      messages.selectBranch(sessionId, user.id)
      await service.prepareBranch(sessionId, user.id)
      expect(service.inspect(sessionId)).toMatchObject({ topicId: topic, assistantMessageId: assistant.id })
      expect(application.get('CacheService').getShared(AGENT_SESSION_STREAM_TOPIC_CACHE_KEY(sessionId))).toBe(topic)
      const answer = Promise.withResolvers<{ approved: boolean }>()
      toolApprovalRegistry.register({
        approvalId: 'B-approval',
        toolCallId: 'B-call',
        sessionId,
        contextId: root.id,
        toolName: 'read',
        originalInput: {},
        resolve: answer.resolve
      })
      expect(service.respondToolApproval('B-approval', { approved: true })).toEqual({ ok: true })
      await expect(answer.promise).resolves.toMatchObject({ approved: true })
      expect(decisions).toEqual([topic])
      expect(service.abortPendingTurn(sessionId, 'test-stop', root.id)).toBe(true)
      expect(turn.abortController!.signal.aborted).toBe(true)
    } finally {
      await service._doDestroy()
      MockApplicationUtils.resetServices()
    }
  })

  it('keeps one reader and the complete reply when selecting a restored secondary root', async () => {
    const { user, service, iterators, connection } = await recoveredSecondaryRoot()
    const submitted = vi.spyOn(connection, 'send')
    try {
      messages.selectBranch(input.sessionId, user.id)
      await service.prepareBranch(input.sessionId, user.id)
      const assistant = messages.saveMessage({
        sessionId: input.sessionId,
        parentId: user.id,
        message: { role: 'assistant', status: 'pending', data: { parts: [] } }
      })
      const run = service.beginTurn({
        ...input,
        agentType: 'pi-durable',
        topicId: `agent-session:${input.sessionId}`,
        assistantMessageId: assistant.id,
        userMessage: user
      })
      const source = service.openTurnStream({
        sessionId: input.sessionId,
        turnId: run.turnId,
        signal: run.abortController.signal
      })
      const result = await pipeMessageStream(
        source,
        run.abortController.signal,
        { id: assistant.id, role: 'assistant' },
        () => {},
        () => {},
        () => {}
      )
      expect(result.finalMessage?.parts).toContainEqual(expect.objectContaining({ type: 'text', text: 'Hello world' }))
      expect(iterators).toHaveBeenCalledTimes(1)
      expect(submitted.mock.calls.map(([command]) => command.message.id)).toEqual([user.id])
      for (const listener of run.listeners)
        await listener.onDone({ status: 'success', finalMessage: result.finalMessage })
      expect(messages.getSessionMessage(input.sessionId, assistant.id).status).toBe('success')
    } finally {
      await service._doDestroy()
    }
  })

  it.each([false, true])(
    'restores a pending peer with cleared Agent default=%s and its frozen request settings',
    async (clearDefault) => {
      sharedHosts()
      input = { ...input, reasoningEffort: 'high', fastMode: true }
      const sourceInput = { ...input }
      const parent = await connect()
      await parent.connection.send({ message: message('initial boundary') })
      const answer = await savedAnswer(parent)
      const forkId = await new AgentSessionForkOperations().fork(input.sessionId, answer.id)
      const held = gate()
      script = respondingModel(() => held.wait(assistantReply('unfinished source answer')))
      parent.events.length = 0
      await parent.connection.send({ message: message('pending source input') })
      await held.reached
      await parent.connection.close()
      if (clearDefault) {
        dbh.db.update(agentSessionTable).set({ model: modelId }).where(eq(agentSessionTable.id, input.sessionId)).run()
        dbh.db.update(agentTable).set({ model: null }).where(eq(agentTable.id, input.agentId)).run()
      }
      const recoveredEvents: AgentRuntimeEvent[] = []
      let recovered: PiDurableRuntimeConnection | undefined
      mocks.binding.mockImplementation(async (next: AgentRuntimeConnectInput, _provider, _model, _usage, shared) => {
        const model = { ...MODEL, provider: next.sessionId }
        const stream = respondingModel(() =>
          assistantReply(`${next.sessionId}:${next.reasoningEffort}:${next.fastMode}`)
        ).model
        if (!shared) return createTestBinding({ model, stream })
        shared.registerProvider(model.provider, {
          api: model.api,
          apiKey: 'fixture',
          baseUrl: model.baseUrl,
          models: [model],
          streamSimple: stream
        })
        return { modelRuntime: shared, model: shared.getModel(model.provider, model.id)! }
      })
      mocks.adopt.mockImplementation(
        (_input: AgentRuntimeConnectInput, _context: unknown, connection: PiDurableRuntimeConnection) => {
          recovered = connection
          connections.push(connection)
          void (async () => {
            for await (const event of connection.events) recoveredEvents.push(event)
          })()
        }
      )
      input = { ...input, sessionId: forkId, reasoningEffort: 'low', fastMode: false }
      const [fork] = await Promise.all([connect(), driver.recoverWork()])
      await expect.poll(() => recoveredEvents.some((event) => event.type === 'turn-complete')).toBe(true)
      expect(text(recoveredEvents)).toContain(`${sourceInput.sessionId}:high:true`)
      expect(recovered!['runtime']).toBe(fork.connection['runtime'])
      await fork.connection.send({ message: message('independent fork input') })
      await done(fork.events)
      expect(text(fork.events)).toContain(`${forkId}:low:false`)
      expect([...recoveredEvents, ...fork.events].filter((event) => event.type === 'error')).toEqual([])
      held.open()
    }
  )

  it('retains an identifiable inert native preparation when product publication fails', async () => {
    sharedHosts()
    const parent = await connect()
    await parent.connection.send({ message: message('publication boundary') })
    const answer = await savedAnswer(parent)
    const before = dbh.db.select().from(agentSessionTable).all().length
    dbh.sqlite.exec(
      "CREATE TRIGGER reject_durable_fork BEFORE INSERT ON agent_session_message WHEN NEW.session_id != '" +
        input.sessionId +
        "' BEGIN SELECT RAISE(ABORT, 'publication failed'); END"
    )
    try {
      await expect(new AgentSessionForkOperations().fork(input.sessionId, answer.id)).rejects.toThrow(
        'publication failed'
      )
    } finally {
      dbh.sqlite.exec('DROP TRIGGER reject_durable_fork')
    }
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(before)
    const records = await readForkResources()
    expect(records).toEqual([
      expect.objectContaining({
        nativeDisposition: 'retained',
        nativePreparations: [
          expect.objectContaining({ backendId: prepareDurableBranch(input.sessionId).durableStoreId })
        ]
      })
    ])
    const calls = script.calls.length
    await new AgentSessionForkOperations().recover()
    await parent.connection.drainChildWrites()
    expect(script.calls).toHaveLength(calls)
    parent.events.length = 0
    setScript([assistantReply('source remains usable')])
    await parent.connection.send({ message: message('continue source') })
    await done(parent.events)
    expect(text(parent.events)).toContain('source remains usable')
  })

  it('uses native Durable tool phases and forwards the generation phase parent', async () => {
    const captured: SpanEntity[] = []
    const provider = new BasicTracerProvider()
    vi.spyOn(trace, 'getTracer').mockImplementation((name) => provider.getTracer(name))
    const preferences = application.get('PreferenceService')
    const previous = preferences.get('app.developer_mode.enabled')
    await preferences.set('app.developer_mode.enabled', true)
    observabilitySinks.register({
      id: 'durable-native-test',
      writeSpanEntity: (span) => {
        captured.push(span)
      }
    })
    input.trace = {
      topicId: `agent-session:${input.sessionId}`,
      sessionId: input.sessionId,
      turnId: 'native-turn',
      traceId: '11111111111111111111111111111111',
      rootSpanId: '2222222222222222'
    }
    setScript([
      {
        ...assistantReply(''),
        content: [toolCallPart('native-tool', 'bash', { command: 'printf native-telemetry' })],
        stopReason: 'toolUse'
      },
      assistantReply('finished')
    ])
    const parents: ReturnType<typeof getPiTraceContext>[] = []
    const original = script.model
    script.model = (model, context, options) => {
      parents.push(getPiTraceContext(options?.telemetry))
      return original(model, context, options)
    }
    try {
      const current = await connect()
      await current.connection.send({ message: message('run a tool') })
      // Native shell execution and model streaming can exceed the event poll's timeout.
      await current.connection.drainChildWrites()
      await done(current.events)
      await current.connection.close()
      expect(text(current.events)).toContain('finished')
      const submission = captured.find((span) => span.name === 'pi.durable.submit')
      expect(submission).toMatchObject({ traceId: input.trace.traceId, parentId: input.trace.rootSpanId })
      const tool = captured.find((span) => span.attributes?.['tool.call_id'] === 'native-tool')
      expect(tool).toMatchObject({
        name: 'pi.durable.phase',
        status: 'OK',
        attributes: { 'tool.name': 'bash', outcome: 'done' }
      })
      expect(tool?.events?.some((event) => event.name === 'pi.durable.entry')).toBe(true)
      expect(parents).toHaveLength(2)
      for (const parent of parents) {
        expect(parent).toMatchObject({ sessionId: input.sessionId, traceId: input.trace.traceId })
        expect(captured.find((span) => span.id === parent?.rootSpanId)?.name).toBe('pi.durable.phase')
      }
      expect(
        captured.some((span) =>
          ['pi.generate_content', 'pi.execute_tool', 'pi.ai.request', 'pi.ai.poll'].includes(span.name)
        )
      ).toBe(false)
    } finally {
      await preferences.set('app.developer_mode.enabled', previous)
      await provider.shutdown()
    }
  })

  it('restores concurrent roots using the provider names committed in their native checkpoints', async () => {
    sharedHosts()
    const gateway = await vi.importActual<typeof GatewayBinding>('./gatewayModelBinding')
    const aliases: string[] = []
    const requests: { sessionId: string; prompt: string; effort?: string; fast?: boolean }[] = []
    const held = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
    let stage: 'initial' | 'hold' | 'restore' = 'initial'
    mocks.binding.mockImplementation(async (...args: Parameters<typeof gateway.createPiGatewayModelBinding>) => {
      // Create the old database using the production binding that predated recovery aliases.
      const result =
        stage === 'restore'
          ? await gateway.createPiGatewayModelBinding(...args)
          : await gateway.createPiGatewayModelBinding(args[0], args[1], args[2], args[3], args[4], args[5])
      aliases.push(result.model.provider)
      return result
    })
    const transport = application.get('ApiGatewayService')
    const routes = transport.createAgentObjectTransports
    const unexpectedProtocol = async (): Promise<never> => {
      throw new Error('Expected an OpenAI Chat Completions request')
    }
    transport.createAgentObjectTransports = (request) => ({
      'openai-responses': unexpectedProtocol,
      'anthropic-messages': unexpectedProtocol,
      'google-generative-ai': unexpectedProtocol,
      'openai-completions': async (body, { signal }) => {
        const prompt = String(body.messages.at(-1)?.content)
        requests.push({ sessionId: request.sessionId, prompt, effort: request.reasoningEffort, fast: request.fastMode })
        if (stage === 'hold') {
          held.get(request.sessionId)!.resolve()
          await new Promise<never>((_resolve, reject) => {
            signal!.throwIfAborted()
            signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
          })
        }
        const text = 'reply to ' + prompt
        return {
          status: 200,
          headers: new Headers(),
          events: (async function* () {
            yield {
              id: uuid(),
              object: 'chat.completion.chunk',
              created: 1,
              model: body.model,
              choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }]
            }
          })()
        }
      }
    })
    try {
      input = { ...input, reasoningEffort: 'low', fastMode: false }
      const primaryId = input.sessionId
      const primary = await connect()
      await primary.connection.send({ message: message('create fork boundary') })
      const answer = await savedAnswer(primary)
      const secondaryId = await new AgentSessionForkOperations().fork(primaryId, answer.id)
      input = { ...input, sessionId: secondaryId, reasoningEffort: 'high', fastMode: true }
      const secondary = await connect()
      stage = 'hold'
      for (const id of [primaryId, secondaryId]) held.set(id, Promise.withResolvers<void>())
      const secondInput = message('secondary prompt')
      await secondary.connection.send({ message: secondInput })
      await held.get(secondaryId)!.promise
      input = { ...input, sessionId: primaryId, reasoningEffort: 'low', fastMode: false }
      const firstInput = message('primary prompt')
      await primary.connection.send({ message: firstInput })
      await held.get(primaryId)!.promise
      await primary.connection.close()
      await secondary.connection.close()
      expect(aliases.slice(0, 2)).toEqual(['test', expect.stringMatching(/^cherry-gateway\//)])
      stage = 'restore'
      requests.length = 0
      const sinks = new Map<string, AgentRuntimeEvent[]>()
      mocks.adopt.mockImplementation(
        (target: AgentRuntimeConnectInput, _context, connection: PiDurableRuntimeConnection) => {
          const events: AgentRuntimeEvent[] = []
          sinks.set(target.sessionId, events)
          connections.push(connection)
          void (async () => {
            for await (const event of connection.events) events.push(event)
          })()
        }
      )
      const storage = application.get('AgentWorkspaceStorageService')
      const orphan = join(application.getPath('feature.agents.system_workspaces'), '2026-10-14', uuid())
      mkdirSync(orphan, { recursive: true })
      writeFileSync(join(orphan, 'data'), 'retained')
      const sweep = () => storage.reclaimOrphanWorkspace(orphan, { now: Date.now() + 60000, freshnessGateMs: 0 })
      expect(storage.cleanupStatus()).toMatchObject({ count: 0 })
      const recoveryStart = connections.length
      const binding = vi.spyOn(DurableBackend.prototype as unknown as { bind(): void }, 'bind')
      binding.mockImplementationOnce(function (this: DurableBackend) {
        vi.spyOn(this.runtime, 'shutdown').mockRejectedValueOnce(new Error('shutdown interrupted'))
        throw new Error('binding interrupted')
      })
      await driver.recoverWork()
      binding.mockRestore()
      const unresolved = storage.listUnconfirmedUsage()
      expect(unresolved).toHaveLength(2)
      expect(connections).toHaveLength(recoveryStart)
      expect(await sweep()).toContain(orphan)
      await expect(driver.connect(input)).rejects.toBeInstanceOf(NativeContextUnavailableError)
      expect(await driver.retryWorkspaceCleanup('unrelated')).toBe(false)
      expect(await driver.retryWorkspaceCleanup(unresolved[0].id)).toBe(true)
      expect(storage.listUnconfirmedUsage()).toEqual([])
      const start = vi
        .spyOn(PiDurableRuntimeConnection.prototype, 'start')
        .mockRejectedValueOnce(new Error('observation failed'))
      const shutdown = DurableBackend.prototype.shutdown
      const stop = vi
        .spyOn(DurableBackend.prototype, 'shutdown')
        .mockImplementationOnce(function (this: DurableBackend) {
          vi.spyOn(this.runtime, 'shutdown').mockRejectedValueOnce(new Error('shutdown interrupted'))
          return shutdown.call(this)
        })
      try {
        await driver.recoverWork()
        const pending = storage.listUnconfirmedUsage()
        expect(pending).toHaveLength(2)
        expect(connections).toHaveLength(recoveryStart)
        expect(await driver.retryWorkspaceCleanup(pending[0].id)).toBe(true)
        expect(stop.mock.contexts[1]).toBe(stop.mock.contexts[0])
        expect(storage.listUnconfirmedUsage()).toEqual([])
      } finally {
        start.mockRestore()
        stop.mockRestore()
      }
      await driver.recoverWork()
      await Promise.all([...sinks.values()].map((events) => done(events, 5000)))
      const status = async (id: string, context: string, inputId: string) => {
        const result = await lookupNativeInput(id, context, inputId)
        if (result.status !== 'confirmed' || !result.value.found) return result
        return result.value.input.error?.code ?? result.value.input.outcome
      }
      const result = {
        primary: await status(primaryId, primary.connection.contextId!, firstInput.id),
        secondary: await status(secondaryId, secondary.connection.contextId!, secondInput.id),
        requests: requests.toSorted((a, b) => a.prompt.localeCompare(b.prompt))
      }
      expect(result, 'Production gateway registrations: ' + aliases.join(' → ')).toEqual({
        primary: 'completed',
        secondary: 'completed',
        requests: [
          { sessionId: primaryId, prompt: 'primary prompt', effort: 'low', fast: false },
          { sessionId: secondaryId, prompt: 'secondary prompt', effort: 'high', fast: true }
        ]
      })
      expect(text(sinks.get(primaryId)!)).toContain('reply to primary prompt')
      expect(text(sinks.get(secondaryId)!)).toContain('reply to secondary prompt')
      const recovered = connections.splice(recoveryStart)
      expect(recovered).toHaveLength(2)
      await recovered[0].close()
      const last = recovered[1]
      const owner = last['access']!.owner
      vi.spyOn(owner.runtime, 'shutdown').mockRejectedValueOnce(new Error('shutdown interrupted'))
      await expect(last.close()).rejects.toThrow('shutdown interrupted')
      const pending = storage.listUnconfirmedUsage()
      expect(pending.every((record) => last.ownsRecoveryUsage(record.id))).toBe(true)
      expect(pending.map((record) => record.sessionId).sort()).toEqual([primaryId, secondaryId].sort())
      await last.close()
      expect(storage.listUnconfirmedUsage()).toEqual([])
    } finally {
      transport.createAgentObjectTransports = routes
    }
  })

  it.each(['vision', 'text', 'cloud', 'coordinator'])(
    'inlines images only for ordinary local vision (%s)',
    async (route) => {
      if (route === 'coordinator') await selectCoordinator()
      const fileEntryId = uuid()
      const bytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#123456' } })
        .png()
        .toBuffer()
      const content = bytes.toString('base64')
      const read = vi.fn().mockResolvedValue({ content, mime: 'image/png' })
      MockApplicationUtils.setService('FileManager', { read })
      onTestFinished(() => MockApplicationUtils.resetServices())
      dbh.db
        .insert(fileEntryTable)
        .values({
          id: fileEntryId,
          origin: 'internal',
          name: 'sample',
          ext: 'png',
          size: bytes.length,
          cleanupPolicy: 'delete_when_unreferenced'
        })
        .run()
      snapshot.model = {
        ...snapshot.model,
        providerId: route === 'cloud' ? 'test' : 'local-llm',
        inputModalities: route === 'text' ? ['text'] : ['text', 'image']
      }
      mocks.binding.mockImplementation(async () =>
        createTestBinding({ model: { ...MODEL, input: ['text', 'image'] }, stream: script.model })
      )
      const { connection, events } = await connect()
      const parts = [
        { type: 'text' as const, text: 'Which color?' },
        {
          type: 'file' as const,
          mediaType: 'image/png',
          filename: 'sample.png',
          url: pathToFileURL(join(directory, 'sample.png')).href,
          providerMetadata: { cherry: { fileEntryId } }
        },
        {
          type: 'file' as const,
          mediaType: 'image/png',
          filename: 'other.png',
          url: pathToFileURL(join(directory, 'other.png')).href
        }
      ]
      const user = messages.saveMessage({
        sessionId: input.sessionId,
        message: { id: uuid(), role: 'user', data: { parts } }
      })
      await connection.send({ message: user })
      await done(events)
      const request = script.calls[0].messages.find((message) => message.role === 'user')
      expect(JSON.stringify(request?.content)).toContain('other.png')
      if (route === 'coordinator') {
        expect(read).not.toHaveBeenCalled()
        expect(request?.content).toMatch(/file_[a-f0-9]+ "sample\.png"/)
        expect(request?.content).not.toContain(directory)
      } else if (route === 'vision') {
        expect(request?.content).toContainEqual({ type: 'image', mimeType: 'image/png', data: content })
        expect(JSON.stringify(request?.content)).not.toContain('sample.png')
        expect(read).toHaveBeenCalledTimes(1)
      } else {
        expect(request?.content).toContain('sample.png')
        expect(read).not.toHaveBeenCalled()
      }
      expect(text(events)).toContain('Hello world')
    }
  )

  it.each(['steer', 'followUp'] as const)(
    'includes managed composer images in a %s submitted during an active turn',
    async (kind) => {
      const fileEntryId = uuid()
      const bytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#123456' } })
        .png()
        .toBuffer()
      const content = bytes.toString('base64')
      const read = vi.fn().mockResolvedValue({ content, mime: 'image/png' })
      MockApplicationUtils.setService('FileManager', { read })
      onTestFinished(() => MockApplicationUtils.resetServices())
      dbh.db
        .insert(fileEntryTable)
        .values({
          id: fileEntryId,
          origin: 'internal',
          name: 'sample',
          ext: 'png',
          size: bytes.length,
          cleanupPolicy: 'delete_when_unreferenced'
        })
        .run()
      snapshot.model = { ...snapshot.model, providerId: 'local-llm', inputModalities: ['text', 'image'] }
      mocks.binding.mockImplementation(async () =>
        createTestBinding({ model: { ...MODEL, input: ['text', 'image'] }, stream: script.model })
      )
      setScript([assistantReply('next answer')])
      const finish = holdResponse('first answer')
      const { connection, events } = await connect()
      await connection.send({ message: message('first') })
      await expect.poll(() => text(events)).toBe('first answer')
      const queued = messages.saveMessage({
        sessionId: input.sessionId,
        message: {
          id: uuid(),
          role: 'user',
          data: {
            parts: [
              { type: 'text', text: 'Queued image' },
              {
                type: 'file',
                mediaType: 'image/png',
                filename: 'sample.png',
                url: pathToFileURL(join(directory, 'sample.png')).href,
                providerMetadata: { cherry: { fileEntryId } }
              }
            ]
          }
        }
      })
      await expect(submitBusy(connection, kind, queued)).resolves.toMatchObject({ status: 'acknowledged' })
      finish()
      await done(events)
      const delivered = script.calls
        .flatMap((call) => call.messages)
        .find((item) => JSON.stringify(item.content).includes('Queued image'))
      expect(delivered?.content).toContainEqual({ type: 'image', mimeType: 'image/png', data: content })
      expect(JSON.stringify(delivered?.content)).not.toContain('sample.png')
      expect(read).toHaveBeenCalledTimes(1)
    }
  )

  function message(text: string) {
    return messages.saveMessage({
      sessionId: input.sessionId,
      message: { id: uuid(), role: 'user', data: { parts: [{ type: 'text', text }] } }
    })
  }
  function submitBusy(
    connection: PiDurableRuntimeConnection,
    kind: 'steer' | 'followUp',
    user: ReturnType<typeof message>
  ) {
    bindNativeInput(input.sessionId, connection.contextId!, user)
    return connection.threadInput![kind]!.submit({ inputId: runtimeId(user.id), message: user })
  }
  it.skipIf(process.platform === 'win32')(
    'links retained Code Mode Bash to its native terminal execution',
    { tags: ['native/macos'] },
    async () => {
      const { terminalConversationId } = await import('@main/services/terminal/contracts')
      setScript([
        assistantReply(
          [toolCallPart('script', 'codemode', { code: "await tools.bash({command:'printf nested-terminal'})" })],
          'toolUse'
        ),
        assistantReply('finished')
      ])
      const { connection, events, handle } = await connect()
      await connection.send({ message: message('run nested Bash') })
      await connection.drainChildWrites()
      await done(events)
      const { resources } = terminalService.listForView(terminalConversationId.parse(input.sessionId))
      expect(resources).toHaveLength(1)
      const [resource] = resources
      expect(resource.toolTaskId).toBeTruthy()
      let nested: unknown
      await handle.observe((event) => {
        if (event.type === 'snapshot')
          nested = event.messages
            .flatMap((message) => message.parts)
            .find((part) => part.type === 'dynamic-tool' && part.toolName === 'bash')
      })
      expect(nested).toMatchObject({
        toolCallId: resource.toolCallId,
        callProviderMetadata: { pi: { nested: true, toolTaskId: resource.toolTaskId } }
      })
    }
  )

  async function connect() {
    const connection = await driver.connect(input)
    connections.push(connection)
    const nativeInputs: InputState[] = []
    const handle = (connection as unknown as { handle: PiDurableThreadHandle }).handle
    await handle.observe((event) => {
      if (event.type === 'snapshot') nativeInputs.push(...event.inputs)
      if (event.type === 'input.changed') nativeInputs.push(event.input)
    })
    const events: AgentRuntimeEvent[] = []
    const consuming = (async () => {
      for await (const event of connection.events) events.push(event)
    })()
    return { connection, events, consuming, nativeInputs, handle }
  }
  async function done(events: AgentRuntimeEvent[], timeout?: number) {
    await expect
      .poll(() => events.some((event) => event.type === 'turn-complete' || event.type === 'error'), { timeout })
      .toBe(true)
  }
  function projected(events: AgentRuntimeEvent[]) {
    const messages = new Map<
      string,
      Extract<AgentRuntimeEvent, { type: 'message-projection' }>['projection']['messages'][number]
    >()
    for (const event of events) {
      if (event.type === 'message.tool-output') {
        const message = messages.get(event.ref.id)
        if (message) {
          const parts = message.parts.slice()
          parts[event.part] = event.tool
          messages.set(message.id, { ...message, parts })
        }
        continue
      }
      if (event.type !== 'message-projection') continue
      for (const old of [...Object.keys(event.projection.replaces), ...event.projection.removed]) messages.delete(old)
      for (const message of event.projection.messages)
        if (event.projection.live.includes(message.id)) messages.set(message.id, message)
    }
    return [...messages.values()]
  }
  const text = (events: AgentRuntimeEvent[]) =>
    projected(events)
      .filter((message) => message.role === 'assistant')
      .flatMap((message) => message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])))
      .join('')
  it('preserves a bracketed native initialization cause through desktop serialization', async () => {
    const runtimeRequire = createRequire(
      createRequire(import.meta.url).resolve('@cherrystudio/agent-runtime-pi-durable')
    )
    const { Harness } = await import(runtimeRequire.resolve('@earendil-works/pi-durable'))
    vi.spyOn(Harness, 'open').mockRejectedValueOnce(new Error('[SQLITE_BUSY] database is locked; apiKey=private-key'))
    let failure: unknown
    try {
      await connect()
    } catch (error) {
      failure = error
    }

    expect(failure).toBeInstanceOf(Error)
    const serialized = serializeError(failure)
    expect(serialized).toMatchObject({
      errorSource: 'local',
      message: 'Pi Durable initialize: native-error — [SQLITE_BUSY] database is locked; apiKey="<redacted>"'
    })
    expect(JSON.stringify(serialized)).not.toContain('private-key')
  })

  it('reports output truncation before the desktop completion boundary', async () => {
    const response = assistantReply('', 'length')
    response.content = [{ type: 'thinking', thinking: 'Partial reasoning' }]
    setScript([response])
    const { connection, events } = await connect()
    const user = message('Solve a reasoning task')
    await connection.send({ message: user })
    await done(events)

    const boundary = events.findIndex((event) => event.type === 'turn-complete')
    expect(boundary).toBeGreaterThanOrEqual(0)
    expect(events.slice(0, boundary)).toContainEqual(
      expect.objectContaining({
        type: 'input-state',
        input: expect.objectContaining({
          inputId: user.id,
          outcome: 'unanswered',
          error: expect.objectContaining({ code: 'output-truncated' })
        })
      })
    )
  })

  it('loads workspace instructions and reflects changes on later model requests', async () => {
    const project = join(directory, 'project')
    const cwd = join(project, 'nested')
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(project, 'AGENTS.md'), 'Parent workspace instruction')
    writeFileSync(join(cwd, 'AGENTS.md'), 'Original workspace instruction')
    writeFileSync(join(cwd, 'CLAUDE.md'), 'Fallback workspace instruction')
    const agentDir = application.getPath('feature.agents.pi.root')
    writeFileSync(join(agentDir, 'AGENTS.md'), 'Global workspace instruction')
    dbh.db
      .update(agentWorkspaceTable)
      .set({ path: cwd })
      .where(eq(agentWorkspaceTable.id, snapshot.session.workspaceId))
      .run()
    snapshot.session = agentSessionService.getById(input.sessionId)

    const { connection, events } = await connect()
    await connection.send({ message: message('First request') })
    await done(events)
    expect(script.calls[0].systemPrompt).toContain('Global workspace instruction')
    expect(script.calls[0].systemPrompt).toContain('Parent workspace instruction')
    expect(script.calls[0].systemPrompt).toContain('Original workspace instruction')
    expect(script.calls[0].systemPrompt).not.toContain('Fallback workspace instruction')

    writeFileSync(join(cwd, 'AGENTS.md'), 'Updated workspace instruction')
    events.length = 0
    await connection.send({ message: message('Second request') })
    await done(events)
    expect(script.calls[1].systemPrompt).toContain('Updated workspace instruction')
    expect(script.calls[1].systemPrompt).not.toContain('Original workspace instruction')

    unlinkSync(join(cwd, 'AGENTS.md'))
    events.length = 0
    await connection.send({ message: message('Third request') })
    await done(events)
    expect(script.calls[2].systemPrompt).toContain('Fallback workspace instruction')
    expect(script.calls[2].systemPrompt).not.toContain('Updated workspace instruction')
  })
  it.each([false, true])('limits PowerShell exposure to Windows and honors disabledTools (%s)', async (disabled) => {
    snapshot.agent.disabledTools = disabled ? ['PowerShell'] : []
    const { connection, events } = await connect()
    await connection.send({ message: message('List available tools') })
    await done(events)
    const names = script.calls[0].tools.map((tool) => tool.name)
    if (process.platform === 'win32' && !disabled) expect(names).toContain('powershell')
    else expect(names).not.toContain('powershell')
  })

  it.runIf(process.platform === 'win32')(
    'runs PowerShell with Unicode paths and the configured PATH despite an invalid standalone Pi shell',
    { tags: ['native/windows'] },
    async () => {
      const externalSettings = join(directory, 'external.pi.settings_file')
      const settings = JSON.stringify({ shellPath: 'powershell.exe' })
      writeFileSync(externalSettings, settings)
      vi.spyOn(commandResolver, 'autoDiscoverGitBash').mockReturnValue(null)
      const binDirectory = join(directory, 'test bin')
      mkdirSync(binDirectory)
      writeFileSync(join(binDirectory, 'cherry-path-probe.cmd'), '@echo off\r\necho PATH probe succeeded\r\n')
      const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'Path'
      vi.mocked(getShellEnv).mockResolvedValue({
        [pathKey]: `${binDirectory};${process.env[pathKey] ?? ''}`
      })
      setScript([
        assistantReply(
          [
            {
              type: 'toolCall',
              id: 'powershell-file',
              name: 'powershell',
              arguments: {
                command:
                  "Set-Content -LiteralPath './报告 with spaces.txt' -Value 'PowerShell 正常' -Encoding utf8; Get-Content -LiteralPath './报告 with spaces.txt'; & cherry-path-probe.cmd"
              }
            }
          ],
          'toolUse'
        ),
        assistantReply('PowerShell finished')
      ])
      const { connection, events } = await connect()
      await connection.send({ message: message('Write and read the PowerShell fixture') })
      await done(events, 10_000)
      expect(
        readFileSync(join(directory, '报告 with spaces.txt'), 'utf8')
          .replace(/^\uFEFF/, '')
          .trim()
      ).toBe('PowerShell 正常')
      const output = projected(events)
        .flatMap((entry) => entry.parts)
        .find((part) => part.type === 'dynamic-tool' && part.toolCallId === 'powershell-file')
      expect(JSON.stringify(output)).toContain('PATH probe succeeded')
      expect(JSON.stringify(output)).toContain('PowerShell 正常')
      expect(output).toMatchObject({ state: 'output-available' })
      expect(readFileSync(externalSettings, 'utf8')).toBe(settings)
    }
  )

  // An idle observation during summary generation must not finish the owning desktop turn.
  it.each(['complete', 'error', 'stop', 'close'] as const)(
    'keeps manual compaction owned through %s',
    async (outcome) => {
      const summary = gate()
      mocks.binding.mockImplementation(async () =>
        createTestBinding({ model: { ...MODEL, contextWindow: 1_000_000 }, stream: script.model })
      )
      script = respondingModel((call) =>
        call.systemPrompt.startsWith('You are a context summarization assistant')
          ? summary.wait(assistantReply('Remember the original objective', outcome === 'error' ? 'error' : 'stop'))
          : assistantReply('answer')
      )
      const { connection, events } = await connect()
      await connection.send({ message: message('Original objective') })
      await done(events)
      events.length = 0
      await connection.send({ message: message('Recent context '.repeat(8000)) })
      await done(events)
      events.length = 0
      const compacting = connection.send({ message: message('/compact') })
      try {
        await summary.reached
        expect(events.some((event) => event.type === 'compaction-start')).toBe(true)
        expect(events.filter((event) => event.type === 'turn-complete' || event.type === 'error')).toEqual([])
        await expect(connection.send({ message: message('overlapping input') })).rejects.toThrow('compacting')
        if (outcome === 'stop') await connection.interrupt()
        if (outcome === 'close') await connection.close()
      } finally {
        summary.open()
        await compacting
      }
      if (outcome === 'close') {
        expect(
          events.filter((event) => event.type === 'turn-complete' || event.type === 'compaction-complete')
        ).toEqual([])
        return
      }
      await done(events)
      if (outcome === 'error') {
        expect(events.filter((event) => event.type === 'compaction-complete')).toEqual([])
        expect(events.filter((event) => event.type === 'error')).toHaveLength(1)
        return
      }
      if (outcome !== 'complete') {
        expect(
          events.filter((event) => event.type === 'compaction-complete' || event.type === 'turn-complete')
        ).toEqual([])
        expect(events.filter((event) => event.type === 'error')).toHaveLength(1)
        return
      }
      const terminals = events.filter((event) => event.type === 'compaction-complete' || event.type === 'turn-complete')
      expect(terminals.map((event) => event.type)).toEqual(['compaction-complete', 'turn-complete'])
      expect(events.filter((event) => event.type === 'error')).toEqual([])
    }
  )

  it.each(['success', 'overflow'] as const)(
    'reports %s during automatic compaction of a reused root',
    async (outcome) => {
      snapshot.model.contextWindow = 100_000
      snapshot.compactionPercent = 20
      mocks.binding.mockImplementation(async () =>
        createTestBinding({ model: { ...MODEL, contextWindow: 100_000 }, stream: script.model })
      )
      script = respondingModel((call) => {
        if (outcome === 'overflow' && call.systemPrompt.startsWith('You are a context summarization assistant')) {
          return { ...assistantReply('', 'error'), errorMessage: 'context_length_exceeded' }
        }
        const answer = assistantReply('summary or answer')
        if (script.calls.length === 1) return answer
        return { ...answer, usage: { ...answer.usage, input: 25000, totalTokens: 25007 } }
      })
      const { connection, events } = await connect()
      await connection.send({ message: message('Original research objective') })
      await done(events)
      events.length = 0
      await connection.send({ message: message('Previous findings '.repeat(9000)) })
      await done(events)
      events.length = 0
      await connection.send({ message: message('Continue research') })
      await done(events)
      expect(events).toContainEqual({ type: 'compaction-start', trigger: 'auto' })
      if (outcome === 'overflow') {
        expect(events.find((event) => event.type === 'error')?.error).toMatchObject({
          message: expect.stringContaining('context_length_exceeded')
        })
      } else {
        expect(events.some((event) => event.type === 'compaction-complete')).toBe(true)
      }
    }
  )

  it('reports unchanged history when standalone /compact has no summary to commit', async () => {
    BaseService.resetInstances()
    const service = new AgentSessionRuntimeService()
    try {
      await service._doInit()
      sharedHosts()
      message('Short saved conversation')
      const head = messages.captureHead(input.sessionId)

      await expect(service.runSlashCommand(input.sessionId, '/compact')).resolves.toMatchObject({
        accepted: true,
        notice: { severity: 'info', title: 'No summary was committed; the conversation is unchanged.' }
      })
      expect(messages.captureHead(input.sessionId)).toBe(head)
      expect(service.isSessionBusy(input.sessionId)).toBe(false)
      expect(script.calls).toHaveLength(0)
    } finally {
      await service._doDestroy()
    }
  })

  it('keeps a prior Claude transcript claimed during post-/clear standalone /compact until Pi Durable admits input', async () => {
    BaseService.resetInstances()
    const service = new AgentSessionRuntimeService()
    try {
      await service._doInit()
      registerRuntimeDrivers()
      sharedHosts()

      const claudeProjectsDir = application.getPath('feature.agents.claude.projects')
      const projDir = join(claudeProjectsDir, 'proj-clear')
      mkdirSync(projDir, { recursive: true })
      const transcriptPath = join(projDir, 'cc-before-compact.jsonl')
      writeFileSync(transcriptPath, '{"type":"user"}\n')

      const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, input.sessionId))
      const hClaude = contexts.activateContext(
        prepareClaudeBranch(input.sessionId, '', 'cc-before-compact', rootId).id,
        'cc-before-compact',
        { supersedeSession: false }
      ).activated
      const u1 = messages.saveMessage({
        sessionId: input.sessionId,
        parentId: rootId,
        contextId: hClaude.id,
        message: { role: 'user', data: { parts: [{ type: 'text', text: 'claude turn before clear' }] } }
      })
      const a1 = messages.saveMessage({
        sessionId: input.sessionId,
        parentId: u1.id,
        contextId: hClaude.id,
        message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'claude reply' }] } }
      })
      const clearMsg = messages.saveMessage({
        sessionId: input.sessionId,
        parentId: a1.id,
        message: { role: 'system', status: 'success', data: { parts: [{ type: 'data-clear', data: {} }] } }
      })
      messages.selectBranch(input.sessionId, clearMsg.id)

      await expect(service.runSlashCommand(input.sessionId, '/compact')).resolves.toMatchObject({ accepted: true })
      expect(contexts.context(hClaude.id).status).toBe('active')
      expect(contexts.isNativeThreadClaimed('claude-code', 'cc-before-compact')).toBe(true)
      await runScopedAutoGc([contexts.context(hClaude.id)])
      expect(existsSync(transcriptPath)).toBe(true)

      await service._doDestroy()
      input = { ...input, branchHead: clearMsg.id }
      const reopened = await connect()
      setScript([assistantReply('First durable answer after clear')])
      await reopened.connection.send({ message: message('first durable turn after clear') })
      await savedAnswer(reopened)

      expect(contexts.context(hClaude.id).status).toBe('reclaimable')
      expect(contexts.isNativeThreadClaimed('claude-code', 'cc-before-compact')).toBe(false)
      await runScopedAutoGc([contexts.context(hClaude.id)])
      expect(existsSync(transcriptPath)).toBe(false)
    } finally {
      if (service.isReady) await service._doDestroy()
    }
  })

  it.each([
    { modelLimit: 0, summaryBudget: 13_107 },
    { modelLimit: 4096, summaryBudget: 4096 }
  ])(
    'writes a standalone compaction summary with a model limit of $modelLimit',
    async ({ modelLimit, summaryBudget }) => {
      mocks.binding.mockImplementation(async () =>
        createTestBinding({
          model: { ...MODEL, contextWindow: 1_000_000, maxTokens: modelLimit },
          stream: script.model
        })
      )
      setScript([assistantReply('First answer'), assistantReply('Second answer'), assistantReply('Compacted history')])
      const { connection, events } = await connect()
      await connection.send({ message: message('Original objective') })
      await done(events)
      events.length = 0
      await connection.send({ message: message('Recent context '.repeat(8000)) })
      await done(events)

      await expect(connection.compact!()).resolves.toEqual({
        status: 'confirmed',
        value: { compacted: true, summary: 'Compacted history' }
      })
      expect(script.calls).toHaveLength(3)
      expect(script.calls[2].maxTokens).toBe(summaryBudget)
    }
  )

  it('shows an unchanged-history reply when manual compaction has no summary to commit', async () => {
    const { connection, events } = await connect()
    await connection.send({ message: message('/compact') })
    await done(events)
    expect(text(events)).toBe('No summary was committed; the conversation is unchanged.')
    expect(events.filter((event) => event.type === 'compaction-complete')).toEqual([{ type: 'compaction-complete' }])
    expect(script.calls).toHaveLength(0)
  })

  // A freshly allocated Durable root must not resolve the verifier's initialization ID as a child.
  it.each([false, true])('verifies and completes a goal with imported history: %s', async (withHistory) => {
    snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: 'auto' }
    if (withHistory) {
      message('Remember mango from the imported conversation')
      input.branchHead = messages.saveMessage({
        sessionId: input.sessionId,
        message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Mango recorded' }] } }
      }).id
    }
    script = respondingModel((call) => {
      if (call.systemPrompt.startsWith('Evaluate whether the objective'))
        return assistantReply('{"verdict":"met","reason":"Output is present"}')
      const results = call.messages.filter((entry) => entry.role === 'toolResult')
      const completed = results.find((entry) => entry.toolName === 'update_goal')
      if (completed) return assistantReply('GOAL_VERIFIED')
      const lookup = results.find((entry) => entry.toolName === 'get_goal')
      if (!lookup) return assistantReply([toolCallPart('get-goal', 'get_goal', {})], 'toolUse')
      const body = lookup.content.find((part) => part.type === 'text')!
      if (body.type !== 'text') throw new Error('Goal result has no text')
      const { goal } = JSON.parse(body.text.split('\n')[0])
      return assistantReply(
        [
          toolCallPart('complete-goal', 'update_goal', {
            goal_id: goal.id,
            revision: goal.revision,
            action: 'complete',
            evidence: 'The requested output has been produced.'
          })
        ],
        'toolUse'
      )
    })
    const { connection, events } = await connect()
    const command = message('/goal Produce the requested output')
    await connection.send({
      message: command,
      context: await readSessionHistory(input.sessionId, command.id, connection.contextId)
    })
    // Goal verification spans native scheduling, tool execution and persisted rounds on Windows CI.
    await expect.poll(() => text(events), { timeout: 10_000 }).toContain('GOAL_VERIFIED')
    expect(script.calls.filter((call) => call.systemPrompt.startsWith('Evaluate whether the objective'))).toHaveLength(
      1
    )
    const completion = projected(events)
      .flatMap((message) => message.parts)
      .find((part) => part.type === 'dynamic-tool' && part.toolName === 'update_goal')
    expect(completion).toMatchObject({ state: 'output-available' })
    expect(messages.inputTarget(input.sessionId, command.id)?.locallyHandled).toBeTruthy()
    expect(events.find((event) => event.type === 'autonomous-turn-state' && event.state === 'started')).toMatchObject({
      origin: { kind: 'goal-round', round: 1 }
    })
    if (withHistory) {
      const firstRound = script.calls.find((call) => !call.systemPrompt.startsWith('Evaluate whether the objective'))!
      expect(JSON.stringify(firstRound.messages)).toContain('Remember mango from the imported conversation')
      expect(JSON.stringify(firstRound.messages)).toContain('Mango recorded')
    }
  })

  // Locally handled commands must keep their answer when the desktop consumes message projections.
  it('shows the goal command answer without starting a model turn', async () => {
    const { connection, events } = await connect()
    await connection.send({ message: message('/goal') })
    await done(events)
    expect(text(events)).toBe('No goal is set. Use /goal <objective> to create one.')
    expect(script.calls).toHaveLength(0)
    expect(events.filter((event) => event.type === 'error')).toEqual([])
  })

  it('returns goal status without opening a reply or requiring a saved user input', async () => {
    const { connection, events } = await connect()
    const head = messages.captureHead(input.sessionId)
    const requestId = 'goal-status-request'
    await expect(connection.runSlashCommand('goal', '', requestId, head)).resolves.toMatchObject({
      title: 'No goal is set. Use /goal <objective> to create one.'
    })
    expect(messages.captureHead(input.sessionId)).toBe(head)
    expect(text(events)).toBe('')
    expect(script.calls).toHaveLength(0)
  })

  it.each([false, true])(
    'reads the current workspace Skill descriptor for slash completion (Cursor=%s)',
    async (cursor) => {
      const skillDir = join(directory, cursor ? '.cursor' : '.agents', 'skills', 'review')
      mkdirSync(skillDir, { recursive: true })
      const descriptorPath = join(skillDir, 'SKILL.md')
      const writeDescriptor = (description: string) =>
        writeFileSync(descriptorPath, `---\nname: review\ndescription: ${description}\n---\nReview changes.\n`)
      const catalog = () =>
        cursor ? listCursorSkillCommands(snapshot.session.workspace.path) : listPiSkillCommands(snapshot)

      writeDescriptor('Review this workspace')
      await expect(catalog()).resolves.toMatchObject([
        { name: 'skill:review', description: 'Review this workspace', skillPath: descriptorPath }
      ])
      writeDescriptor('Review the current changes')
      await expect(catalog()).resolves.toMatchObject([{ description: 'Review the current changes' }])
      unlinkSync(descriptorPath)
      await expect(catalog()).resolves.toEqual([])
    }
  )

  it.each(['/goal', '/goal Recall the imported conversation'])(
    'routes %s locally and retains imported history for the next model input after reopening',
    async (command) => {
      snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: 'plan' }
      message('Remember mango from the imported conversation')
      const selected = messages.saveMessage({
        sessionId: input.sessionId,
        message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Mango recorded' }] } }
      })
      input.branchHead = selected.id
      const first = await connect()
      const local = message(command)
      await first.connection.send({
        message: local,
        context: await readSessionHistory(input.sessionId, local.id, first.connection.contextId)
      })
      await done(first.events)
      expect(script.calls).toHaveLength(0)
      expect(text(first.events)).not.toBe('')
      expect(messages.hasContextInput(input.sessionId, first.connection.contextId!)).toBe(true)
      expect(messages.hasContextModelInput(input.sessionId, first.connection.contextId!)).toBe(false)
      const notice = messages.saveMessage({
        sessionId: input.sessionId,
        nativeContextId: first.connection.contextId,
        nativeThreadId: first.handle.thread.id,
        message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: text(first.events) }] } }
      })
      await first.connection.close()
      input.branchHead = notice.id
      const reopened = await connect()
      const followup = message('What did I tell you to remember?')
      await reopened.connection.send({
        message: followup,
        context: await readSessionHistory(input.sessionId, followup.id, reopened.connection.contextId)
      })
      await savedAnswer(reopened)
      expect(JSON.stringify(script.calls[0].messages)).toContain('Mango recorded')
      expect(JSON.stringify(script.calls[0].messages)).toContain('What did I tell you to remember?')
      expect(JSON.stringify(script.calls[0].messages).match(/Previous conversation history/g)).toHaveLength(1)
    }
  )

  // Catches approval edits being shown in the UI but the original write still executing.
  it('executes only approved arguments and returns a question answer to the native loop', async () => {
    snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: 'default' }
    setScript([
      assistantReply([toolCallPart('write', 'write', { path: 'original.txt', content: 'original' })], 'toolUse'),
      assistantReply(
        [
          toolCallPart('ask', 'AskUserQuestion', {
            questions: [
              {
                question: 'Which database?',
                header: 'Database',
                options: [
                  { label: 'Postgres', description: 'Relational' },
                  { label: 'Redis', description: 'In memory' }
                ]
              }
            ]
          })
        ],
        'toolUse'
      ),
      assistantReply('Use Redis')
    ])
    const { connection, events } = await connect()
    await connection.send({ message: message('write and ask') })
    const approvals = () => events.filter((event) => event.type === 'tool-approval-request')
    await expect.poll(() => approvals().length, APPROVAL_WAIT).toBe(1)
    expect(existsSync(join(directory, 'original.txt'))).toBe(false)
    expect(approvals()[0].request.toolCallId).toBe('write')
    toolApprovalRegistry.dispatch(approvals()[0].request.approvalId, {
      approved: true,
      updatedInput: { path: 'approved.txt', content: 'approved' }
    })
    await expect.poll(() => approvals().length, APPROVAL_WAIT).toBe(2)
    expect(script.calls[1].tools.map(({ name }) => name)).toContain('AskUserQuestion')
    expect(approvals()[1].request).toMatchObject({ toolCallId: 'ask', toolName: 'AskUserQuestion' })
    toolApprovalRegistry.dispatch(approvals()[1].request.approvalId, {
      approved: true,
      updatedInput: { answers: { 'Which database?': 'Redis' } }
    })
    await done(events)
    expect(events.filter((event) => event.type === 'error')).toEqual([])
    expect(readFileSync(join(directory, 'approved.txt'), 'utf8')).toBe('approved')
    expect(existsSync(join(directory, 'original.txt'))).toBe(false)
    expect(JSON.stringify(script.calls.at(-1)!.messages)).toContain('Redis')
    expect(toolApprovalRegistry.size()).toBe(0)
  })

  describe('MCP and native file approval', () => {
    function mountApprovalTools() {
      const allowed = 'allowed_tool'
      const restricted = 'restricted_tool'
      const server = mcpServerService.create({
        name: 'Approval Fixture',
        isActive: true,
        toolSettings: { [restricted]: { autoApprove: false } }
      })
      snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: 'auto' }
      expect(agentService.attachMcpServerForInstall(snapshot.agent.id, server.id)).toBe(true)
      snapshot.agent.mcps = agentService.getAgent(snapshot.agent.id)!.mcps
      snapshot.mcpServerSnapshots = new Map([[server.id, server]])
      const tools = [allowed, restricted].map(
        (name): McpTool => ({
          id: buildMcpToolWireId({ serverId: server.id, serverName: server.name, toolName: name }),
          name,
          description: 'Approval fixture tool',
          inputSchema: { type: 'object', properties: {} },
          serverId: server.id,
          serverName: server.name,
          type: 'mcp'
        })
      )
      mocks.catalog.mockImplementation((serverId: string) => (serverId === server.id ? tools : []))
      const counts = { allowed: 0, restricted: 0 }
      vi.spyOn(application.get('McpRuntimeService'), 'callTool').mockImplementation(async ({ serverId, name }) => {
        expect(serverId).toBe(server.id)
        if (name === allowed) counts.allowed++
        else if (name === restricted) counts.restricted++
        else throw new Error(`Unexpected MCP tool: ${name}`)
        return { content: [{ type: 'text', text: `Executed ${name}` }] }
      })

      return {
        server,
        allowed,
        counts,
        allowedPiName: buildPiMcpToolName(server.id, allowed),
        restrictedPiName: buildPiMcpToolName(server.id, restricted),
        search: assistantReply(
          [toolCallPart('search', 'tool_search', { query: 'approval fixture', limit: 2 })],
          'toolUse'
        )
      }
    }

    beforeEach(async () => {
      await mountDesktopServers()
    })

    const callTool = (id: string, name: string, args = {}) => assistantReply([toolCallPart(id, name, args)], 'toolUse')

    it('compacts five discarded tool results and dispatches each pending assistant on its edit fork', async () => {
      sharedHosts()
      BaseService.resetInstances()
      onTestFinished(() => BaseService.resetInstances())
      const service = new AgentSessionRuntimeService()
      const eligibility = vi
        .spyOn(application.get('AgentSessionRuntimeService'), 'canCompactDurableStore')
        .mockImplementation((ownEditOperationId) => service.canCompactDurableStore(ownEditOperationId))
      onTestFinished(() => eligibility.mockRestore())
      const { allowedPiName, search } = mountApprovalTools()
      let current = await connect()
      await current.connection.send({ message: message('retain prefix') })
      const prefix = await savedAnswer(current)
      const storeId = contexts.context(current.connection.contextId!).durableStoreId!
      const file = () => application.getPath('feature.agents.durable.stores', contexts.durableStore(storeId).fileName)
      let user = message('large result')
      let replyId = uuid()
      for (let i = 0; i < 5; i++) {
        const marker = 'discarded-tool-result-' + i
        vi.mocked(application.get('McpRuntimeService').callTool).mockResolvedValue({
          content: [{ type: 'text', text: marker }]
        })
        current.events.length = 0
        setScript([search, callTool('large-' + i, allowedPiName), assistantReply('large answer')])
        await current.connection.send({ message: user })
        await savedAnswer(current, 10000, replyId)
        const target = {
          messageId: user.id,
          version: messages.readEditSnapshotTx(dbh.db, input.sessionId, user.id).version
        }
        replyId = uuid()
        let before = 0
        const edited = await service['forks'].edit(
          input.sessionId,
          target,
          async () => {
            expect(service.canCompactDurableStore()).toBe(false)
            expect(service.canCompactDurableStore('other')).toBe(false)
            await current.connection.close()
            // Seed the persisted tool entry directly so MCP output limits cannot shrink the fixture.
            const native = new DatabaseSync(file())
            try {
              const payload = marker + 'x'.repeat(2 * 1024 * 1024)
              expect(
                native
                  .prepare('UPDATE entries SET record = replace(record, ?, ?) WHERE instr(record, ?) > 0')
                  .run(marker, payload, marker).changes
              ).toBe(1)
            } finally {
              native.close()
            }
            before = statSync(file()).size
            expect(readFileSync(file()).includes(marker)).toBe(true)
          },
          (tx, nativeId, contextId) => {
            const [row] = messages.saveMessagesTx(tx, {
              sessionId: input.sessionId,
              messages: [
                { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'replacement ' + i }] } },
                { id: replyId, role: 'assistant', status: 'pending', data: { parts: [] } }
              ]
            })
            const reserved = reserveDurableBranchTx(tx, input.sessionId, row.id, nativeId, contextId)
            messages.stampMessageContextTx(tx, input.sessionId, [row.id, replyId], reserved.id)
            return { row, reserved }
          }
        )
        const after = statSync(file()).size
        const discarded = readFileSync(file()).includes('discarded-tool-result-')
        input = { ...input, branchHead: replyId }
        current = await connect()
        expect(current.connection.contextId).toBe(edited.reserved.id)
        expect(discarded).toBe(false)
        expect(after).toBeLessThan(before - 2 * 1024 * 1024)
        expect(after).toBeLessThan(1024 * 1024)
        user = edited.row
      }
      setScript([assistantReply('resumed')])
      await current.connection.send({ message: user })
      await savedAnswer(current, 10000, replyId)
      expect(JSON.stringify(script.calls[0].messages)).toContain('retain prefix')
      const fork = await new AgentSessionForkOperations().fork(input.sessionId, prefix.id)
      expect(messages.listSessionMessages(fork).items).toHaveLength(2)
    }, 60000)
    it('exposes configuration arguments to the model when tool_search loads the deferred tool', async () => {
      snapshot.agent.disabledTools = ['codemode']
      const name = 'mcp__workspace__config_update'
      setScript([callTool('search', 'tool_search', { query: name, limit: 1 }), assistantReply('Found settings')])
      const { connection, events } = await connect()
      await connection.send({ message: message('Find the settings tool') })
      await done(events, 5000)
      expect(script.calls[0].tools.some((tool) => tool.name === name)).toBe(false)
      const loaded = script.calls[1].tools.find((tool) => tool.name === name)
      expect(loaded?.parameters).toMatchObject({
        properties: {
          permissionMode: expect.any(Object),
          instructions: expect.any(Object),
          language: expect.any(Object)
        }
      })
    })

    it('denies a cron update from an adopted secondary root without a grant while the foreground is interactive', async () => {
      const { user, sibling, root, connection, service } = await recoveredSecondaryRoot()
      const { sessionId, agentId } = input
      const scheduler = new SchedulerService()
      const jobs = new JobManager()
      const tasks = new AgentJobsService()
      MockApplicationUtils.setService('AgentSessionRuntimeService', service)
      MockApplicationUtils.setService('SchedulerService', scheduler)
      MockApplicationUtils.setService('JobManager', jobs)
      MockApplicationUtils.setService('AgentJobsService', tasks)
      try {
        await scheduler._doInit()
        await jobs._doInit()
        await tasks._doInit()
        const task = tasks.createTask(agentId, {
          name: 'report',
          prompt: 'Original instructions',
          timeoutMinutes: 10,
          trigger: { kind: 'interval', ms: 3_600_000 },
          workspace: { type: 'system' }
        })
        const cron = 'mcp__schedules__cron'
        const search = () => callTool('search', 'tool_search', { query: cron, limit: 1 })
        const update = (message: string) => callTool('update', cron, { action: 'update', id: task.id, message })
        const held = gate()
        script = respondingModel(() => held.wait(search()))
        const assistant = messages.saveMessage({
          sessionId,
          parentId: sibling.id,
          message: { role: 'assistant', status: 'pending', data: { parts: [] } }
        })
        const run = service.beginTurn({
          ...input,
          agentType: 'pi-durable',
          topicId: `agent-session:${sessionId}`,
          assistantMessageId: assistant.id,
          userMessage: sibling
        })
        const signal = run.abortController.signal
        const source = service.openTurnStream({ sessionId, turnId: run.turnId, signal })
        const foreground = pipeMessageStream(
          source,
          signal,
          { id: assistant.id, role: 'assistant' },
          () => {},
          () => {},
          () => {}
        )
        try {
          await held.reached
          expect(service.getInteractionState(sessionId)).toMatchObject({
            currentTurn: 'interactive',
            userResponse: 'stream'
          })
          expect(service.getInteractionState(sessionId, root.id)).toMatchObject({
            currentTurn: 'none',
            userResponse: 'unavailable'
          })
          setScript([search(), update('Secondary instructions'), assistantReply('Secondary done')])
          const secondary = script
          await connection.send({ message: user })
          await expect.poll(() => secondary.calls.length).toBe(3)
          expect.soft(agentTaskService.getTask(agentId, task.id)?.prompt).toBe(task.prompt)
          expect.soft(secondary.calls[2].messages).toContainEqual(
            expect.objectContaining({
              role: 'toolResult',
              toolName: cron,
              isError: true,
              content: [
                expect.objectContaining({
                  text: expect.stringContaining('no active turn')
                })
              ]
            })
          )
        } finally {
          setScript([update('Foreground instructions'), assistantReply('Foreground done')])
          held.open()
          await foreground
        }
        expect(script.calls.at(-1)?.messages).toContainEqual(
          expect.objectContaining({ role: 'toolResult', toolName: cron, isError: false })
        )
        expect(agentTaskService.getTask(agentId, task.id)?.prompt).toBe('Foreground instructions')
      } finally {
        await service._doDestroy()
        await tasks._doStop()
        await jobs._doStop()
        await scheduler._doStop()
        MockApplicationUtils.resetServices()
        BaseService.resetInstances()
      }
    })

    it('never dispatches a nested MCP call after its server is deactivated while awaiting consent', async () => {
      const { server, counts, restrictedPiName, search } = mountApprovalTools()
      setScript([
        search,
        callTool('nested', 'codemode', { code: `await tools.${restrictedPiName}({})` }),
        assistantReply('Finished')
      ])
      const { connection, events } = await connect()
      const requests = () => events.filter((event) => event.type === 'tool-approval-request')
      await connection.send({ message: message('Call the restricted tool from codemode') })
      await expect
        .poll(() => requests().map((event) => event.request.toolName), APPROVAL_WAIT)
        .toEqual([restrictedPiName])
      mcpServerService.update(server.id, { isActive: false })
      toolApprovalRegistry.dispatch(requests()[0].request.approvalId, { approved: true })
      await done(events, APPROVAL_WAIT.timeout)
      expect(events.filter((event) => event.type === 'error')).toEqual([])
      expect(requests()).toHaveLength(1)
      expect(toolApprovalRegistry.size()).toBe(0)
      expect(counts.restricted).toBe(0)
    })

    it('preserves the nested parent and revokes consent across server disable and re-enable', async () => {
      const { server, counts, restrictedPiName, search } = mountApprovalTools()
      setScript([
        search,
        callTool('nested', 'codemode', { code: `await tools.${restrictedPiName}({})` }),
        assistantReply('Finished')
      ])
      const { connection, events } = await connect()
      const requests = () => events.filter((event) => event.type === 'tool-approval-request')
      await connection.send({ message: message('Call the restricted tool from codemode') })
      await expect.poll(() => requests().length, APPROVAL_WAIT).toBe(1)
      const request = requests()[0].request
      expect.soft(request.providerMetadata?.cherry?.parentToolCallId).toBe('nested')
      mcpServerService.update(server.id, { isActive: false })
      mcpServerService.update(server.id, { isActive: true })
      toolApprovalRegistry.dispatch(request.approvalId, { approved: true })
      await done(events, APPROVAL_WAIT.timeout)
      expect(counts.restricted).toBe(0)
      expect(toolApprovalRegistry.size()).toBe(0)
    })

    it('executes only approved MCP calls and applies saved policy changes on the same connection', async () => {
      const { server, allowed, counts, allowedPiName, restrictedPiName, search } = mountApprovalTools()
      setScript([
        search,
        callTool('allowed', allowedPiName),
        callTool('approve-restricted', restrictedPiName),
        callTool('deny-restricted', restrictedPiName),
        assistantReply('Finished first turn'),
        callTool('newly-allowed', restrictedPiName),
        assistantReply('Finished second turn'),
        callTool('newly-restricted', allowedPiName),
        assistantReply('Finished third turn')
      ])
      const { connection, events } = await connect()
      const approvalEvents = () => events.filter((event) => event.type === 'tool-approval-request')

      await connection.send({ message: message('Use both tools') })
      await expect.poll(() => approvalEvents().length, APPROVAL_WAIT).toBe(1)
      expect(script.calls[1].tools.map(({ name }) => name)).toEqual(
        expect.arrayContaining([allowedPiName, restrictedPiName])
      )
      expect(approvalEvents()[0].request).toMatchObject({
        toolCallId: 'approve-restricted',
        toolName: restrictedPiName
      })
      expect(counts).toEqual({ allowed: 1, restricted: 0 })
      toolApprovalRegistry.dispatch(approvalEvents()[0].request.approvalId, { approved: true })

      await expect.poll(() => approvalEvents().length, APPROVAL_WAIT).toBe(2)
      expect(approvalEvents()[1].request).toMatchObject({
        toolCallId: 'deny-restricted',
        toolName: restrictedPiName
      })
      expect(counts.restricted).toBe(1)
      toolApprovalRegistry.dispatch(approvalEvents()[1].request.approvalId, { approved: false })
      await done(events, APPROVAL_WAIT.timeout)
      expect(counts.restricted).toBe(1)
      expect(script.calls[4].messages).toContainEqual(
        expect.objectContaining({ role: 'toolResult', toolCallId: 'deny-restricted', isError: true })
      )
      expect(events.filter((event) => event.type === 'error')).toEqual([])
      expect(approvalEvents()).toHaveLength(2)

      events.length = 0
      mcpServerService.update(server.id, { toolSettings: {} })
      await connection.send({ message: message('Use the newly allowed tool') })
      await done(events, APPROVAL_WAIT.timeout)
      expect(events.filter((event) => event.type === 'error')).toEqual([])
      expect(approvalEvents()).toHaveLength(0)
      expect(counts.restricted).toBe(2)

      events.length = 0
      mcpServerService.update(server.id, { toolSettings: { [allowed]: { autoApprove: false } } })
      await connection.send({ message: message('Use the newly restricted tool') })
      await expect.poll(() => approvalEvents().length, APPROVAL_WAIT).toBe(1)
      expect(approvalEvents()[0].request).toMatchObject({
        toolCallId: 'newly-restricted',
        toolName: allowedPiName
      })
      expect(counts.allowed).toBe(1)
      toolApprovalRegistry.dispatch(approvalEvents()[0].request.approvalId, { approved: true })
      await done(events, APPROVAL_WAIT.timeout)
      expect(events.filter((event) => event.type === 'error')).toEqual([])
      expect(approvalEvents()).toHaveLength(1)
      expect(counts).toEqual({ allowed: 2, restricted: 2 })
    })

    it('withdraws a parked external MCP approval when unbound from a non-coordinator Agent without disturbing AskUserQuestion', async () => {
      const { counts, restrictedPiName, search } = mountApprovalTools()
      agentService.updateAgent(input.agentId, { configuration: { permission_mode: 'auto' } })
      mocks.capture.mockImplementation(async () => {
        const liveAgent = { ...agentService.getAgent(input.agentId)!, model: modelId }
        return {
          ...snapshot,
          agent: liveAgent,
          signature: JSON.stringify({
            mcps: liveAgent.mcps ?? [],
            disabledTools: liveAgent.disabledTools ?? []
          })
        }
      })
      const autoResolved: Array<{ approvalId: string; approved: boolean; reevaluated?: boolean }> = []
      const subscription = toolApprovalRegistry.onAutoResolved((entry) => {
        autoResolved.push({
          approvalId: entry.approvalId,
          approved: entry.decision.approved,
          reevaluated: entry.decision.reevaluated
        })
      })
      onTestFinished(() => subscription.dispose())
      setScript([
        search,
        callTool('restricted-unbind', restrictedPiName),
        assistantReply(
          [
            toolCallPart('ask-keep', 'AskUserQuestion', {
              questions: [
                {
                  question: 'Continue anyway?',
                  header: 'Continue',
                  options: [
                    { label: 'Yes', description: 'Keep going' },
                    { label: 'No', description: 'Stop' }
                  ]
                }
              ]
            })
          ],
          'toolUse'
        ),
        assistantReply('Finished after unbind')
      ])
      const { connection, events } = await connect()
      const approvalEvents = () => events.filter((event) => event.type === 'tool-approval-request')

      await connection.send({ message: message('Use the external MCP tool and ask me a question') })
      await expect.poll(() => approvalEvents().length, APPROVAL_WAIT).toBe(1)

      const mcpApproval = approvalEvents()[0].request
      expect(mcpApproval).toMatchObject({ toolCallId: 'restricted-unbind', toolName: restrictedPiName })
      expect(toolApprovalRegistry.peek(mcpApproval.approvalId)).toBeDefined()

      agentService.updateAgent(input.agentId, { mcps: [] })
      expect(await connection.reconcile({ modelId: input.modelId })).toBe('rebuild')

      expect(toolApprovalRegistry.peek(mcpApproval.approvalId)).toBeUndefined()
      expect(autoResolved).toEqual([{ approvalId: mcpApproval.approvalId, approved: false, reevaluated: true }])
      expect(toolApprovalRegistry.dispatch(mcpApproval.approvalId, { approved: true })).toBeUndefined()

      await expect.poll(() => approvalEvents().length, APPROVAL_WAIT).toBe(2)
      const askApproval = approvalEvents()[1].request
      expect(askApproval).toMatchObject({ toolCallId: 'ask-keep', toolName: 'AskUserQuestion' })
      expect(toolApprovalRegistry.peek(askApproval.approvalId)).toBeDefined()

      // A further policy signature change leaves unrelated AskUserQuestion prompts pending.
      agentService.updateAgent(input.agentId, { disabledTools: ['bash'] })
      expect(await connection.reconcile({ modelId: input.modelId })).toBe('rebuild')
      expect(toolApprovalRegistry.peek(askApproval.approvalId)).toBeDefined()

      expect(
        toolApprovalRegistry.dispatch(askApproval.approvalId, {
          approved: true,
          updatedInput: { answers: { 'Continue anyway?': 'Yes' } }
        })
      ).toBeDefined()
      await done(events, APPROVAL_WAIT.timeout)

      expect(events.filter((event) => event.type === 'error')).toEqual([])
      expect(counts.restricted).toBe(0)
      expect(toolApprovalRegistry.size()).toBe(0)
      expect(script.calls.at(-1)!.messages).toContainEqual(
        expect.objectContaining({
          role: 'toolResult',
          toolCallId: 'restricted-unbind',
          isError: true
        })
      )
    })

    it.each(['default', 'acceptEdits'] as const)(
      'uses automatic MCP access in %s only within the current turn scope',
      async (mode) => {
        const { counts, allowedPiName, search } = mountApprovalTools()
        snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: mode }
        setScript([
          search,
          callTool('interactive', allowedPiName),
          assistantReply('Done'),
          callTool('headless', allowedPiName),
          assistantReply('Done')
        ])
        const { connection, events } = await connect()
        await connection.send({ message: message('Use the tool') })
        await done(events, APPROVAL_WAIT.timeout)
        expect(counts.allowed).toBe(1)
        events.length = 0
        mocks.interaction.mockReturnValue({ currentTurn: 'headless', userResponse: 'unavailable' })
        await connection.send({ message: message('Use it unattended') })
        await done(events, APPROVAL_WAIT.timeout)
        expect(script.calls.at(-1)!.messages).toContainEqual(
          expect.objectContaining({ role: 'toolResult', toolCallId: 'headless', isError: true })
        )
        expect(counts.allowed).toBe(1)
        expect(events.filter((event) => event.type === 'error' || event.type === 'tool-approval-request')).toEqual([])
      }
    )

    it.each(['default', 'acceptEdits', 'auto'] as const)(
      'executes authorized headless MCP and file calls in %s',
      async (mode) => {
        const { server, counts, allowedPiName, restrictedPiName, search } = mountApprovalTools()
        snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: mode }
        input.headless = true
        mocks.interaction.mockReturnValue({
          currentTurn: 'headless',
          userResponse: 'unavailable',
          autoApproveHeadlessTools: true
        })
        const path = `task-${mode}.txt`
        setScript([
          search,
          callTool('allowed', allowedPiName),
          callTool('restricted', restrictedPiName),
          callTool('nested', 'codemode', { code: `await tools.${restrictedPiName}({})` }),
          callTool('create', 'write', { path, content: 'initial' }),
          callTool('update', 'edit', { path, edits: [{ oldText: 'initial', newText: 'edited' }] }),
          assistantReply('Finished')
        ])
        const { connection, events } = await connect()
        await connection.send({ message: message('Use both tools and edit a new file') })
        await done(events, APPROVAL_WAIT.timeout)
        expect(events.filter((event) => event.type === 'error' || event.type === 'tool-approval-request')).toEqual([])
        expect(toolApprovalRegistry.size()).toBe(0)
        expect.soft(counts).toEqual({ allowed: 1, restricted: 0 })
        const messages = script.calls.at(-1)!.messages
        for (const toolCallId of ['allowed', 'create', 'update']) {
          expect(messages).toContainEqual(expect.objectContaining({ role: 'toolResult', toolCallId, isError: false }))
        }
        for (const toolCallId of ['restricted', 'nested']) {
          expect(messages).toContainEqual(
            expect.objectContaining({
              role: 'toolResult',
              toolCallId,
              isError: true,
              content: expect.arrayContaining([
                expect.objectContaining({ text: expect.stringContaining(MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL) })
              ])
            })
          )
        }
        expect(readFileSync(join(directory, path), 'utf8')).toBe('edited')
        expect(mcpServerService.getById(server.id).toolSettings?.restricted_tool.autoApprove).toBe(false)
      }
    )

    it('keeps authorized headless writes inside native roots', async () => {
      const outside = await realpath(tempDir('outside-pi'))
      symlinkSync(outside, join(directory, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
      snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: 'default' }
      input.headless = true
      mocks.interaction.mockReturnValue({
        currentTurn: 'headless',
        userResponse: 'unavailable',
        autoApproveHeadlessTools: true
      })
      setScript([
        callTool('direct', 'write', { path: join(outside, 'direct.txt'), content: 'outside' }),
        callTool('linked', 'write', { path: 'escape/linked.txt', content: 'outside' }),
        assistantReply('Finished')
      ])
      const { connection, events } = await connect()
      await connection.send({ message: message('Try both outside paths') })
      await done(events, APPROVAL_WAIT.timeout)
      for (const toolCallId of ['direct', 'linked']) {
        expect(script.calls.at(-1)!.messages).toContainEqual(
          expect.objectContaining({ role: 'toolResult', toolCallId, isError: true })
        )
        expect(existsSync(join(outside, `${toolCallId}.txt`))).toBe(false)
      }
      expect(events.filter((event) => event.type === 'tool-approval-request')).toEqual([])
    })

    it('returns unattended denials for direct and nested MCP calls to the next model request', async () => {
      const { counts, allowedPiName, restrictedPiName, search } = mountApprovalTools()
      input.headless = true
      mocks.interaction.mockReturnValue({ currentTurn: 'headless', userResponse: 'unavailable' })
      setScript([
        search,
        callTool('allowed', allowedPiName),
        callTool('restricted', restrictedPiName),
        callTool('nested', 'codemode', { code: `await tools.${restrictedPiName}({})` }),
        assistantReply('Finished')
      ])
      const { connection, events } = await connect()
      await connection.send({ message: message('Use both tools, including from a script') })
      await done(events, APPROVAL_WAIT.timeout)

      expect(events.filter((event) => event.type === 'error' || event.type === 'tool-approval-request')).toEqual([])
      expect(script.calls[1].tools.map(({ name }) => name)).toEqual(
        expect.arrayContaining([allowedPiName, restrictedPiName])
      )
      expect(counts).toEqual({ allowed: 1, restricted: 0 })
      for (const [index, toolCallId, toolName] of [
        [3, 'restricted', restrictedPiName],
        [4, 'nested', 'codemode']
      ] as const) {
        expect(script.calls[index].messages).toContainEqual(
          expect.objectContaining({
            role: 'toolResult',
            toolCallId,
            toolName,
            isError: true,
            content: expect.arrayContaining([
              expect.objectContaining({ text: expect.stringContaining(MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL) })
            ])
          })
        )
      }
    })
  })

  // Catches a mid-turn mode switch that only reaches the next turn: the running turn's next tool call
  // would still be approved (or skipped) under the mode the user just left.
  it.each([
    { from: 'bypassPermissions', to: 'default', asksForWrite: true },
    { from: 'default', to: 'bypassPermissions', asksForWrite: false }
  ] as const)('applies a $from → $to switch to the running turn', async ({ from, to, asksForWrite }) => {
    snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: from }
    setScript([
      assistantReply(
        [
          toolCallPart('ask', 'AskUserQuestion', {
            questions: [
              {
                question: 'Continue?',
                header: 'Continue',
                options: [
                  { label: 'Yes', description: 'Go on' },
                  { label: 'No', description: 'Stop' }
                ]
              }
            ]
          })
        ],
        'toolUse'
      ),
      assistantReply([toolCallPart('write', 'write', { path: 'after-switch.txt', content: 'written' })], 'toolUse'),
      assistantReply('finished')
    ])
    const { connection, events } = await connect()
    await connection.send({ message: message('ask then write') })
    const approvals = () => events.filter((event) => event.type === 'tool-approval-request')
    await expect.poll(() => approvals().length, APPROVAL_WAIT).toBe(1)

    snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: to }
    expect(await connection.reconcile({ modelId: input.modelId })).toBe('patched')
    toolApprovalRegistry.dispatch(approvals()[0].request.approvalId, {
      approved: true,
      updatedInput: { answers: { 'Continue?': 'Yes' } }
    })

    if (asksForWrite) {
      await expect.poll(() => approvals().length, APPROVAL_WAIT).toBe(2)
      expect(approvals()[1].request).toMatchObject({ toolCallId: 'write' })
      expect(existsSync(join(directory, 'after-switch.txt'))).toBe(false)
      toolApprovalRegistry.dispatch(approvals()[1].request.approvalId, { approved: true })
    }
    await done(events, APPROVAL_WAIT.timeout)
    expect(events.filter((event) => event.type === 'error')).toEqual([])
    expect(approvals()).toHaveLength(asksForWrite ? 2 : 1)
    expect(readFileSync(join(directory, 'after-switch.txt'), 'utf8')).toBe('written')
  })

  it('releases a parked write approval when switching default → bypassPermissions mid-turn', async () => {
    snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: 'default' }
    setScript([
      assistantReply([toolCallPart('write-1', 'write', { path: 'durable-released.txt', content: 'ok' })], 'toolUse'),
      assistantReply('durable write completed')
    ])
    const { connection, events } = await connect()
    await connection.send({ message: message('write file') })
    const approvals = () => events.filter((event) => event.type === 'tool-approval-request')
    await expect.poll(() => approvals().length, APPROVAL_WAIT).toBe(1)
    expect(existsSync(join(directory, 'durable-released.txt'))).toBe(false)
    expect(toolApprovalRegistry.size()).toBe(1)

    snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: 'bypassPermissions' }
    expect(await connection.reconcile({ modelId: input.modelId })).toBe('patched')

    await done(events, APPROVAL_WAIT.timeout)
    expect(events.filter((event) => event.type === 'error')).toEqual([])
    expect(toolApprovalRegistry.size()).toBe(0)
    expect(readFileSync(join(directory, 'durable-released.txt'), 'utf8')).toBe('ok')
  })

  it('leaves a parked bash approval pending when switching default → acceptEdits mid-turn', async () => {
    snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: 'default' }
    setScript([
      assistantReply([toolCallPart('bash-stay', 'bash', { command: 'printf kept > durable-kept.txt' })], 'toolUse'),
      assistantReply('done')
    ])
    const { connection, events } = await connect()
    await connection.send({ message: message('run bash') })
    const approvals = () => events.filter((event) => event.type === 'tool-approval-request')
    await expect.poll(() => approvals().length, APPROVAL_WAIT).toBe(1)

    snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: 'acceptEdits' }
    expect(await connection.reconcile({ modelId: input.modelId })).toBe('patched')

    expect(toolApprovalRegistry.size()).toBe(1)
    expect(toolApprovalRegistry.peek(approvals()[0].request.approvalId)).toBeDefined()
    expect(existsSync(join(directory, 'durable-kept.txt'))).toBe(false)
  })

  it('keeps AskUserQuestion pending when switching default → bypassPermissions mid-turn', async () => {
    snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: 'default' }
    setScript([
      assistantReply(
        [
          toolCallPart('ask-keep', 'AskUserQuestion', {
            questions: [
              {
                question: 'Which option?',
                header: 'Option',
                options: [
                  { label: 'A', description: 'First' },
                  { label: 'B', description: 'Second' }
                ]
              }
            ]
          })
        ],
        'toolUse'
      ),
      assistantReply('answered A')
    ])
    const { connection, events } = await connect()
    await connection.send({ message: message('ask me') })
    const approvals = () => events.filter((event) => event.type === 'tool-approval-request')
    await expect.poll(() => approvals().length, APPROVAL_WAIT).toBe(1)

    snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: 'bypassPermissions' }
    expect(await connection.reconcile({ modelId: input.modelId })).toBe('patched')

    expect(toolApprovalRegistry.size()).toBe(1)
    expect(toolApprovalRegistry.peek(approvals()[0].request.approvalId)).toBeDefined()

    toolApprovalRegistry.dispatch(approvals()[0].request.approvalId, {
      approved: true,
      updatedInput: { answers: { 'Which option?': 'A' } }
    })
    await done(events, APPROVAL_WAIT.timeout)
    expect(JSON.stringify(script.calls.at(-1)!.messages)).toContain('A')
  })

  it('applies a channel override for its turn and restores Agent permissions for the next turn', async () => {
    input.permissionModeOverride = 'default'
    input.headless = true
    mocks.interaction.mockReturnValue({ currentTurn: 'headless', userResponse: 'unavailable' })
    setScript([
      assistantReply([toolCallPart('channel-write', 'write', { path: 'channel.txt', content: 'channel' })], 'toolUse'),
      assistantReply('finished channel turn'),
      assistantReply([toolCallPart('desktop-write', 'write', { path: 'desktop.txt', content: 'desktop' })], 'toolUse'),
      assistantReply('finished desktop turn')
    ])
    const { connection, events } = await connect()
    await connection.send({ message: message('write from channel') })
    await done(events)
    expect(text(events)).toContain('finished channel turn')
    expect(existsSync(join(directory, 'channel.txt'))).toBe(false)

    events.length = 0
    mocks.interaction.mockReturnValue({ currentTurn: 'interactive', userResponse: 'stream' })
    expect(await connection.reconcile({ modelId: input.modelId })).toBe('patched')
    await connection.send({ message: message('write from desktop') })
    await done(events)
    expect(readFileSync(join(directory, 'desktop.txt'), 'utf8')).toBe('desktop')
    expect(agentService.getAgent(input.agentId)?.configuration?.permission_mode).toBe('bypassPermissions')
  })

  it('refreshes plugin_context across idle turns and removal while preserving {{time}} and Inline UI', async () => {
    const { buildAgentPrompt } = await vi.importActual<typeof AgentPrompt>('@main/ai/agents/prompt/buildAgentPrompt')
    mocks.prompt.mockImplementation(buildAgentPrompt)
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const initialTime = new Date(2026, 11, 14, 10, 0, 0)
    const laterTime = new Date(2026, 11, 14, 10, 5, 0)
    vi.setSystemTime(initialTime)

    let branch: string | null = 'feat/branch-a'
    await registerBranchContextPlugin(() => branch)
    snapshot.agent.instructions = 'Session opened at {{time}}.'
    expect(snapshot.linkedChannel).toBeNull()
    expect(application.get('PreferenceService').get('chat.gen_ui.enabled')).toBe(true)
    setScript([assistantReply('Turn 1 reply'), assistantReply('Turn 2 reply'), assistantReply('Turn 3 reply')])

    const { connection, events } = await connect()
    await connection.send({ message: message('Turn 1') })
    await done(events)
    expect(script.calls[0].systemPrompt).toContain('Current branch: feat/branch-a')
    expect(script.calls[0].systemPrompt).toContain(initialTime.toLocaleTimeString())
    expect(script.calls[0].systemPrompt).toContain('## Inline UI')
    expect(script.calls[0].systemPrompt).toContain('`mcp__gen_ui__render_ui`')
    expect(script.calls[0].systemPrompt).not.toContain('<plugin_context>\n## Workspace Context from Plugins')

    vi.setSystemTime(laterTime)
    branch = 'feat/branch-b'
    events.length = 0
    expect(await connection.reconcile({ modelId: input.modelId })).toBe('current')
    await connection.send({ message: message('Turn 2') })
    await done(events)
    expect(script.calls[1].systemPrompt).toContain('Current branch: feat/branch-b')
    expect(script.calls[1].systemPrompt).not.toContain('Current branch: feat/branch-a')
    expect(script.calls[1].systemPrompt).toContain(initialTime.toLocaleTimeString())
    expect(script.calls[1].systemPrompt).not.toContain(laterTime.toLocaleTimeString())
    expect(script.calls[1].systemPrompt).toContain('## Inline UI')
    expect(script.calls[1].systemPrompt).toContain('`mcp__gen_ui__render_ui`')

    branch = null
    events.length = 0
    await connection.send({ message: message('Turn 3') })
    await done(events)
    expect(script.calls[2].systemPrompt).not.toContain('Current branch: feat/branch-b')
    expect(script.calls[2].systemPrompt).not.toContain('## Workspace Context from Plugins')
    expect(script.calls[2].systemPrompt).toContain(initialTime.toLocaleTimeString())
    expect(script.calls[2].systemPrompt).toContain('## Inline UI')
  })

  it('patches only plugin_context when transitioning between absent and present without rewriting other sections', async () => {
    const { buildAgentPrompt } = await vi.importActual<typeof AgentPrompt>('@main/ai/agents/prompt/buildAgentPrompt')
    mocks.prompt.mockImplementation(buildAgentPrompt)

    let branch: string | null = null
    await registerBranchContextPlugin(() => branch)
    setScript([
      assistantReply('Turn 1 reply'),
      assistantReply('Turn 2 reply'),
      assistantReply('Turn 3 reply'),
      assistantReply('Turn 4 reply')
    ])

    const { connection, events } = await connect()
    await connection.send({ message: message('Turn 1') })
    await done(events)
    expect(script.calls[0].systemPrompt).not.toContain('## Workspace Context from Plugins')
    expect(script.calls[0].systemPrompt).toContain('</cwd>\n\n<current_date>')
    expect(script.calls[0].messages.filter((m) => m.role === 'system')).toHaveLength(1)

    branch = 'feat/branch-b'
    events.length = 0
    await connection.send({ message: message('Turn 2') })
    await done(events)
    expect(script.calls[1].systemPrompt).toContain('Current branch: feat/branch-b')
    const sys2 = script.calls[1].messages.filter((m) => m.role === 'system')
    expect(sys2).toHaveLength(2)
    expect(Object.keys(sys2[1].sections ?? {})).toEqual(['plugin_context'])

    branch = null
    events.length = 0
    await connection.send({ message: message('Turn 3') })
    await done(events)
    expect(script.calls[2].systemPrompt).not.toContain('feat/branch-b')
    expect(script.calls[2].systemPrompt).not.toContain('## Workspace Context from Plugins')
    expect(script.calls[2].systemPrompt).toContain('</cwd>\n\n<current_date>')
    const sys3 = script.calls[2].messages.filter((m) => m.role === 'system')
    expect(sys3).toHaveLength(3)
    expect(Object.keys(sys3[2].sections ?? {})).toEqual(['plugin_context'])

    branch = 'feat/branch-c'
    events.length = 0
    await connection.send({ message: message('Turn 4') })
    await done(events)
    expect(script.calls[3].systemPrompt).toContain('Current branch: feat/branch-c')
    const sys4 = script.calls[3].messages.filter((m) => m.role === 'system')
    expect(sys4).toHaveLength(4)
    expect(Object.keys(sys4[3].sections ?? {})).toEqual(['plugin_context'])
  })

  // Catches a parked approval card outliving owner shutdown while reopen must still ask again.
  it('reports a pending approval as aborted on close and asks again after reopen', async () => {
    snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: 'default' }
    setScript([assistantReply([toolCallPart('write', 'write', { path: 'a.txt', content: 'a' })], 'toolUse')])
    const aborted: string[] = []
    const subscription = toolApprovalRegistry.onAborted((entry) => aborted.push(entry.approvalId))
    const approvals = (events: AgentRuntimeEvent[]) =>
      events.flatMap((event) => (event.type === 'tool-approval-request' ? [event.request.approvalId] : []))
    const first = await connect()
    await first.connection.send({ message: message('write') })
    await expect.poll(() => approvals(first.events), APPROVAL_WAIT).toHaveLength(1)

    await first.connection.close()
    subscription.dispose()
    expect(aborted).toEqual(approvals(first.events))

    const toolCalls = (events: AgentRuntimeEvent[]) =>
      events.flatMap((event) => (event.type === 'tool-approval-request' ? [event.request.toolCallId] : []))
    const second = await connect()
    // The same call is asked again, under a new approval ID since the first one was retired.
    await expect.poll(() => toolCalls(second.events), APPROVAL_WAIT).toEqual(toolCalls(first.events))
    expect(approvals(second.events)).not.toEqual(approvals(first.events))
    expect(existsSync(join(directory, 'a.txt'))).toBe(false)
  })

  it('streams incrementally and reopens the same SQLite conversation without replaying old text', async () => {
    setScript([assistantReply('first streaming answer')])
    const append = Promise.withResolvers<(suffix: string) => void>()
    const openReasoning = Promise.withResolvers<(text: string) => void>()
    const finish = holdResponse('first streaming', append.resolve, openReasoning.resolve)
    const first = await connect()
    const user = message('first')
    await first.connection.send({ message: user })
    await expect.poll(() => text(first.events)).toBe('first streaming')
    const appendText = await append.promise
    appendText(' answer')
    await expect
      .poll(() => first.events.find((event) => event.type === 'message.text-append'))
      .toMatchObject({ type: 'message.text-append', part: 0, text: ' answer' })
    const open = await openReasoning.promise
    open('check the answer')
    await expect
      .poll(() => first.events.find((event) => event.type === 'message.text-open'))
      .toMatchObject({ kind: 'reasoning', part: 1 })
    expect(first.events.some((event) => event.type === 'turn-complete')).toBe(false)
    finish()
    await done(first.events)
    expect(first.events.filter((event) => event.type === 'message.text-finish').map((event) => event.part)).toEqual([
      0, 1
    ])
    expect(text(first.events)).toBe('first streaming answer')
    expect(first.events.filter((event) => event.type === 'error')).toEqual([])
    const context = prepareDurableBranch(input.sessionId)
    expect(first.nativeInputs.some((state) => state.inputId === user.id && state.outcome === 'completed')).toBe(true)
    expect(messages.inputBinding(input.sessionId, user.id)).toMatchObject({
      contextId: context.id,
      nativeInputId: null
    })
    await first.connection.close()
    setScript([assistantReply('second answer')])
    const second = await connect()
    await second.connection.send({ message: message('second') })
    await done(second.events)
    expect(text(second.events)).toBe('second answer')
    expect(prepareDurableBranch(input.sessionId).nativeThreadId).toBe(context.nativeThreadId)
    expect(JSON.stringify(script.calls[0].messages)).toContain('first streaming answer')
  })

  // Catches Durable dropping provider-reported reasoning tokens from the root turn's usage metadata.
  it('reports reasoning tokens in the root turn usage metadata', async () => {
    const root: { providerSessionId?: string } = {}
    const usage: Usage = {
      input: 5,
      output: 7,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 3,
      totalTokens: 12,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    }
    mocks.binding.mockImplementation(async (_input, _provider, _model, onUsage) =>
      createTestBinding({
        model: MODEL,
        stream: (model, context, options) => {
          onUsage(usage, root.providerSessionId)
          return script.model(model, context, options)
        }
      })
    )
    const { connection, events, handle } = await connect()
    root.providerSessionId = await handle.durable.providerSessionId()
    await connection.send({ message: message('hello') })
    await done(events)

    const metadata = events.flatMap((event) => (event.type === 'message-metadata' ? [event.messageMetadata] : []))
    expect(metadata.at(-1)).toEqual({
      totalTokens: 12,
      stats: { inputTokens: 5, outputTokens: 7, totalTokens: 12, outputTokenDetails: { reasoningTokens: 3 } }
    })
  })

  it('places a late steer as the next input before its model call and records both outcomes', async () => {
    setScript([assistantReply('next answer')])
    const finish = holdResponse('first answer')
    let injected = false
    input.onSteerInjected = () => {
      injected = true
    }
    const fallback = script.model
    script.model = (model, context, options) => {
      const steering = JSON.stringify(context.messages).includes('late correction')
      if (steering && !injected) throw new Error('Model request preceded steer placement')
      return fallback(model, context, options)
    }
    const { connection, events, nativeInputs } = await connect()
    const first = message('first')
    await connection.send({ message: first })
    await expect.poll(() => text(events)).toBe('first answer')
    finish()
    const late = message('late correction')
    await expect(submitBusy(connection, 'steer', late)).resolves.toMatchObject({ status: 'acknowledged' })
    await expect
      .poll(() => nativeInputs.some((state) => state.inputId === late.id && state.outcome === 'completed'), {
        timeout: 10_000
      })
      .toBe(true)
    expect(nativeInputs.some((state) => state.inputId === first.id && state.outcome === 'completed')).toBe(true)
    expect(injected).toBe(true)
    expect(text(events)).toBe('first answernext answer')
    expect(events.filter((event) => event.type === 'error')).toEqual([])
  })

  // Catches a child's incidental bypass mode overriding the root's installation policy.
  it.each([
    { mode: 'default', approved: true },
    { mode: 'default', approved: false },
    { mode: 'auto', approved: true },
    { mode: 'auto', approved: false },
    { mode: 'plan', approved: false },
    { mode: 'bypassPermissions', approved: true }
  ] as const)('uses root $mode for child installs (approved=$approved)', async ({ mode, approved }) => {
    snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: mode }
    const marker = join(directory, 'child-install.txt')
    const prefixMarker = join(directory, 'before-install.txt')
    // A shell function records execution without installing a real package.
    const command = `echo started > "${prefixMarker}"\nnpm() { echo installed > "${marker}"; }\nnpm install -g left-pad`
    let root = ''
    let childResult = ''
    script = respondingModel((call) => {
      root ||= call.sessionId!
      if (call.sessionId !== root) {
        const result = call.messages.find(
          (entry) => entry.role === 'toolResult' && entry.toolCallId === 'child-install'
        )
        if (!result) return assistantReply([toolCallPart('child-install', 'bash', { command })], 'toolUse')
        childResult = JSON.stringify(result)
        return assistantReply('child done')
      }
      if (!call.messages.some((entry) => entry.role === 'toolResult'))
        return assistantReply(
          [toolCallPart('spawn', 'subagent', { description: 'install', prompt: 'install tool', fork: false })],
          'toolUse'
        )
      return assistantReply('parent done')
    })
    const { connection, events } = await connect()
    await connection.send({ message: message('delegate') })
    if (mode === 'default' || mode === 'auto') {
      await expect
        .poll(() => events.filter((event) => event.type === 'tool-approval-request').length, { timeout: 15_000 })
        .toBe(1)
      expect(existsSync(marker)).toBe(false)
      expect(existsSync(prefixMarker)).toBe(false)
      const event = events.find((event) => event.type === 'tool-approval-request')!
      if (event.type !== 'tool-approval-request') throw new Error('Missing installation approval')
      expect(event.request.input).toEqual({ command })
      toolApprovalRegistry.dispatch(event.request.approvalId, { approved })
    }
    await done(events, 15_000)
    expect(existsSync(marker)).toBe(approved)
    expect(existsSync(prefixMarker)).toBe(approved)
    if (mode === 'plan') expect(childResult).toContain('Plan mode is read-only')
    else if (!approved) expect(childResult).toContain('rejected')
    if (mode === 'plan' || mode === 'bypassPermissions')
      expect(events.filter((event) => event.type === 'tool-approval-request')).toEqual([])
    expect(events.filter((event) => event.type === 'error')).toEqual([])
  })

  it('requires approval for subagent writes when the root uses default permissions', async () => {
    snapshot.agent.configuration = { ...snapshot.agent.configuration, permission_mode: 'default' }
    let root = ''
    script = respondingModel((call) => {
      root ||= call.sessionId!
      if (call.sessionId !== root) {
        if (!call.messages.some((entry) => entry.role === 'toolResult' && entry.toolCallId === 'child-write'))
          return assistantReply(
            [toolCallPart('child-write', 'write', { path: 'child-result.txt', content: 'child completed' })],
            'toolUse'
          )
        return assistantReply('child done')
      }
      if (!call.messages.some((entry) => entry.role === 'toolResult'))
        return assistantReply(
          [toolCallPart('spawn', 'subagent', { description: 'write', prompt: 'write result', fork: false })],
          'toolUse'
        )
      return assistantReply('parent done')
    })
    const { connection, events } = await connect()
    await connection.send({ message: message('delegate') })
    const approvals = () => events.filter((event) => event.type === 'tool-approval-request')
    await expect.poll(() => approvals().length, APPROVAL_WAIT).toBe(1)
    expect(approvals()[0].request).toMatchObject({
      toolCallId: 'child-write',
      toolName: 'write',
      providerMetadata: { cherry: { parentToolCallId: 'spawn' } }
    })
    expect(existsSync(join(directory, 'child-result.txt'))).toBe(false)
    toolApprovalRegistry.dispatch(approvals()[0].request.approvalId, { approved: true })
    await done(events, 10_000)
    expect(readFileSync(join(directory, 'child-result.txt'), 'utf8')).toBe('child completed')
    expect(events.filter((event) => event.type === 'error')).toEqual([])
  })

  it('retains independent child output and continuation after reopen', async () => {
    const held = gate()
    let root = ''
    let child = ''
    let childRuns = 0
    script = respondingModel((call) => {
      root ||= call.sessionId!
      if (call.sessionId !== root) {
        child = call.sessionId!
        childRuns++
        return childRuns === 1
          ? held.wait({ ...assistantReply('child first answer'), responseId: 'child-response-1' })
          : { ...assistantReply('child continued answer'), responseId: 'child-response-2' }
      }
      if (!call.messages.some((entry) => entry.role === 'toolResult'))
        return assistantReply(
          [
            toolCallPart('spawn', 'subagent', {
              description: 'research',
              prompt: 'child work',
              background: true,
              fork: false
            })
          ],
          'toolUse'
        )
      return assistantReply('parent done')
    })
    const { connection, events } = await connect()
    const user = message('delegate')
    await connection.send({ message: user })
    await held.reached
    await done(events, CHILD_WAIT.timeout)
    const view = childTimeline(input.sessionId, 'spawn')
    expect(view).toBeDefined()
    expect(view!.snapshot().canSubmit).toBe(true)
    expect(text(events)).not.toContain('child first')
    held.open()
    await expect.poll(() => JSON.stringify(view!.snapshot().messages), CHILD_WAIT).toContain('child first answer')
    await expect.poll(() => view!.snapshot().active, CHILD_WAIT).toBe(false)
    const contextId = view!.snapshot().contextId
    const childIdentity = contexts.context(contextId).nativeThreadId
    await connection.messageChild(contextId, 'continue research')
    await expect.poll(() => JSON.stringify(view!.snapshot().messages), CHILD_WAIT).toContain('child continued answer')
    await expect.poll(() => view!.snapshot().active, CHILD_WAIT).toBe(false)
    expect(contexts.context(contextId).nativeThreadId).toBe(childIdentity)
    const childMessage = view!
      .snapshot()
      .messages.find((message) =>
        message.parts.some((part) => part.type === 'text' && part.text === 'child continued answer')
      )!
    await expect
      .poll(
        () => events.filter((event) => event.type === 'response-start' && event.responseId === 'child-response-2'),
        CHILD_WAIT
      )
      .toContainEqual({
        type: 'response-start',
        responseId: 'child-response-2',
        messageId: childMessage.id
      })
    expect(child).not.toBe(root)
    expect(text(events)).not.toContain('child continued answer')
    expect(events.filter((event) => event.type === 'error')).toEqual([])
    await connection.close()
    const continuedInput = view!
      .snapshot()
      .messages.find(
        (row) =>
          row.role === 'user' && row.parts.some((part) => part.type === 'text' && part.text === 'continue research')
      )!
    const firstReceipt = await lookupNativeInput(contexts.context(contextId).sessionId, contextId, continuedInput.id)
    expect(firstReceipt).toMatchObject({
      status: 'confirmed',
      value: { found: true, input: { inputId: continuedInput.id, outcome: 'completed' } }
    })
    await compactWithOrphan(contextId)
    expect(contexts.context(contextId)).toMatchObject({
      parentContextId: connection.contextId,
      spawnToolCallId: 'spawn',
      nativeThreadId: childIdentity
    })
    setScript([assistantReply('child answer after reopen')])
    const attach = vi.spyOn(ChildThreadProjection.prototype, 'attach')
    const reopened = await connect()
    expect(attach).not.toHaveBeenCalled()
    const restored = childTimeline(input.sessionId, 'spawn')
    expect(restored?.snapshot().contextId).toBe(contextId)
    expect(JSON.stringify(restored?.snapshot().messages)).toContain('child continued answer')
    expect(text(reopened.events)).toBe('')
    await reopened.connection.messageChild(contextId, 'continue after reopen')
    expect(attach).toHaveBeenCalledTimes(1)
    await expect
      .poll(() => JSON.stringify(restored!.snapshot().messages), CHILD_WAIT)
      .toContain('child answer after reopen')
    expect(await lookupNativeInput(contexts.context(contextId).sessionId, contextId, continuedInput.id)).toEqual(
      firstReceipt
    )
    expect(script.calls[0].model.id).toBe(MODEL.id)
  })

  // Catches a continuation saved ahead of child output that the projection has received but not yet written.
  it.each(['acknowledged', 'rejected'] as const)(
    'keeps a %s continuation after child output that is still pending its archive write',
    async (outcome) => {
      const held = gate()
      let root = ''
      let childRuns = 0
      script = respondingModel((call) => {
        root ||= call.sessionId!
        if (call.sessionId !== root) {
          childRuns++
          return childRuns === 1
            ? held.wait(assistantReply('child first answer'))
            : assistantReply('child continued answer')
        }
        if (!call.messages.some((entry) => entry.role === 'toolResult'))
          return assistantReply(
            [
              toolCallPart('spawn', 'subagent', {
                description: 'research',
                prompt: 'child work',
                background: true,
                fork: false
              })
            ],
            'toolUse'
          )
        return assistantReply('parent done')
      })
      const { connection, events } = await connect()
      await connection.send({ message: message('delegate') })
      await held.reached
      await done(events)
      const view = childTimeline(input.sessionId, 'spawn')!
      const contextId = view.snapshot().contextId
      const [child] = await connection['childResources']()
      if (outcome === 'rejected')
        vi.spyOn(child.handle.input.steer, 'submit').mockImplementationOnce(async (draft) => ({
          status: 'rejected',
          inputId: draft.inputId,
          error: { operation: 'submit', code: 'busy', message: 'child is busy' }
        }))
      const order = (messages: readonly { parts: readonly { type: string; text?: string }[] }[]) => {
        const texts = messages.flatMap((entry) =>
          entry.parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
        )
        return { answer: texts.indexOf('child first answer'), steer: texts.indexOf('steer now') }
      }
      const inverted: unknown[] = []
      view.subscribe(() => {
        const { answer, steer } = order(view.snapshot().messages)
        if (steer >= 0 && steer < answer) inverted.push(view.snapshot().messages)
      })
      let steering: Promise<string> | undefined
      await child.handle.observe(async (event) => {
        const delivered =
          event.type === 'snapshot' ? event.messages : event.type === 'message.reconcile' ? [event.message] : []
        if (!steering && JSON.stringify(delivered).includes('child first answer'))
          steering = connection.messageChild(contextId, 'steer now').then(
            () => 'sent',
            (error: Error) => error.message
          )
      })
      held.open()
      await expect.poll(() => steering !== undefined).toBe(true)
      expect(await steering).toBe(outcome === 'rejected' ? 'child is busy' : 'sent')
      if (outcome === 'acknowledged')
        await expect
          .poll(() => JSON.stringify(view.snapshot().messages), CHILD_WAIT)
          .toContain('child continued answer')
      await connection.drainChildWrites()
      const saved = order(savedChildView(contexts.context(contextId)).messages)
      expect(saved.answer).toBeGreaterThanOrEqual(0)
      expect(saved.steer).toBeGreaterThan(saved.answer)
      expect(inverted).toEqual([])
    }
  )

  // Catches releasing a reply between result delivery and the parent notification generation.
  it('keeps spawn and continuation results pending through native notification revisions', async () => {
    const childGates = [gate(), gate()]
    const summaryGates = [gate(), gate()]
    let root = ''
    let childId = ''
    let children = 0
    let summaries = 0
    script = respondingModel((call) => {
      root ||= call.sessionId!
      if (call.sessionId !== root) return childGates[children++].wait(assistantReply('child result'))
      const last = JSON.stringify(call.messages.at(-1))
      if (last.includes('delegate'))
        return assistantReply(
          [toolCallPart('spawn', 'subagent', { description: 'scan', prompt: 'task', background: true })],
          'toolUse'
        )
      if (last.includes('continue-child'))
        return assistantReply(
          [toolCallPart('continue', 'message_subagent', { id: childId, message: 'next task' })],
          'toolUse'
        )
      if (last.includes('Background subagent update'))
        return summaryGates[summaries++].wait(assistantReply('parent summary'))
      return assistantReply('Parent waiting')
    })
    try {
      const { connection, events, handle } = await connect()
      const batches: DurableObservation[] = []
      await handle.durable.observe((batch) => {
        batches.push(batch)
      })
      const pending = () => batches.at(-1)?.backgroundResults
      for (const [index, call] of ['spawn', 'continue'].entries()) {
        await connection.send({ message: message(index === 0 ? 'delegate' : 'continue-child') })
        await childGates[index].reached
        await expect.poll(pending).toMatchObject({ status: 'confirmed', value: { pending: [call] } })
        await expect.poll(() => events.filter((event) => event.type === 'turn-complete').length).toBe(index * 2 + 1)
        const relation = batches
          .map((batch) => batch.events)
          .flat()
          .flatMap((event) =>
            event.type === 'snapshot'
              ? (event.subagents ?? [])
              : event.type === 'subagent.upsert'
                ? [event.subagent]
                : []
          )
          .find((child) => child.child)
        if (!relation?.child) throw new Error('Missing child')
        childId = relation.child.id
        const beforeNotification = batches.length
        childGates[index].open()
        await summaryGates[index].reached
        await expect
          .poll(() => events.findLast((event) => event.type === 'autonomous-turn-state' && event.state === 'started'))
          .toMatchObject({ sourceToolCallIds: [call] })
        expect(
          batches
            .slice(beforeNotification)
            .every(
              (batch) =>
                batch.backgroundResults.status === 'confirmed' && batch.backgroundResults.value.pending.includes(call)
            )
        ).toBe(true)
        summaryGates[index].open()
        await expect.poll(pending).toMatchObject({ status: 'confirmed', value: { active: false, pending: [] } })
      }
      expect(events.filter((event) => event.type === 'error')).toEqual([])
    } finally {
      for (const held of [...childGates, ...summaryGates]) held.open()
    }
  })

  it('drains native background work and blocked child observation before final persistence', async () => {
    const answering = gate()
    const observing = gate()
    let root = ''
    script = respondingModel((call) => {
      root ||= call.sessionId!
      if (call.sessionId !== root) return answering.wait(assistantReply('Final child output'))
      if (!call.messages.some((entry) => entry.role === 'toolResult'))
        return assistantReply(
          [toolCallPart('spawn', 'subagent', { description: 'drain', prompt: 'work', background: true })],
          'toolUse'
        )
      return assistantReply('Parent finished')
    })
    const { connection, events } = await connect()
    await connection.send({ message: message('delegate') })
    await answering.reached
    await done(events)
    const view = childTimeline(input.sessionId, 'spawn')!
    const accept = ThreadMessageProjection.prototype.accept
    let blocked = false
    const observer = vi.spyOn(ThreadMessageProjection.prototype, 'accept').mockImplementation(async function (
      this: ThreadMessageProjection,
      ...args
    ) {
      if (!blocked && JSON.stringify(args).includes('Final child output')) {
        blocked = true
        await observing.wait(undefined)
      }
      return accept.apply(this, args)
    })
    try {
      let drained = false
      const draining = connection.drainChildWrites().then(() => {
        drained = true
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(drained).toBe(false)
      answering.open()
      await observing.reached
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(drained).toBe(false)
      observing.open()
      await draining
      expect(JSON.stringify(savedChildView(contexts.context(view.snapshot().contextId)).messages)).toContain(
        'Final child output'
      )
      const changes = dbh.sqlite.prepare('SELECT total_changes() AS count').get()
      await new Promise((resolve) => setTimeout(resolve, 160))
      expect(dbh.sqlite.prepare('SELECT total_changes() AS count').get()).toEqual(changes)
    } finally {
      answering.open()
      observing.open()
      observer.mockRestore()
    }
  })

  it('reports a provider failure without a native retry and accepts a new input', async () => {
    let attempts = 0
    script = respondingModel(() =>
      ++attempts === 1
        ? { ...assistantReply([], 'error'), errorMessage: '429: CONCURRENCY_LIMITED' }
        : assistantReply('recovered answer')
    )
    const { connection, events, nativeInputs } = await connect()
    await connection.send({ message: message('first input') })
    await done(events)
    expect(attempts).toBe(1)
    expect(nativeInputs.at(-1)).toMatchObject({
      outcome: 'failed',
      error: { code: 'model_error', message: '429: CONCURRENCY_LIMITED' }
    })
    expect(events.some((event) => event.type === 'turn-complete')).toBe(true)
    const boundary = events.length
    await connection.send({ message: message('try again') })
    await expect.poll(() => events.slice(boundary).some((event) => event.type === 'turn-complete')).toBe(true)
    expect(attempts).toBe(2)
    expect(nativeInputs.at(-1)).toMatchObject({ outcome: 'completed' })
    expect(text(events)).toContain('recovered answer')
  })

  // Durable-layer handling of a thrown provider error; the gateway stack logging is covered in gatewayModelBinding.test.ts.
  it('reports a thrown provider TypeError and accepts the next input (#27853)', async () => {
    let attempts = 0
    script = respondingModel(() => {
      if (++attempts === 1) throw new TypeError("Cannot read properties of undefined (reading 'replace')")
      return assistantReply('recovered answer')
    })
    const { connection, events, nativeInputs } = await connect()
    await connection.send({ message: message('first input') })
    await done(events)
    expect(attempts).toBe(1)
    expect(nativeInputs.at(-1)).toMatchObject({
      outcome: 'failed',
      error: { code: 'model_error', message: expect.stringContaining("reading 'replace'") }
    })
    expect(events.some((event) => event.type === 'turn-complete')).toBe(true)
    const boundary = events.length
    await connection.send({ message: message('try again') })
    await expect.poll(() => events.slice(boundary).some((event) => event.type === 'turn-complete')).toBe(true)
    expect(attempts).toBe(2)
    expect(nativeInputs.at(-1)).toMatchObject({ outcome: 'completed' })
    expect(text(events)).toContain('recovered answer')
  })

  it('reports a child provider failure without a native retry and archives the error', async () => {
    let root = ''
    let attempts = 0
    script = respondingModel((call) => {
      root ||= call.sessionId!
      if (call.sessionId !== root)
        return ++attempts === 1
          ? { ...assistantReply([], 'error'), errorMessage: '429: CONCURRENCY_LIMITED' }
          : assistantReply('unexpected retry')
      if (!call.messages.some((entry) => entry.role === 'toolResult'))
        return assistantReply(
          [toolCallPart('spawn', 'subagent', { description: 'failing child', prompt: 'work', background: true })],
          'toolUse'
        )
      return assistantReply('parent done')
    })
    const { connection, events } = await connect()
    await connection.send({ message: message('delegate') })
    await expect
      .poll(
        () =>
          events
            .flatMap((event) =>
              event.type === 'background-task-event' && event.data.title === 'failing child' ? [event.data.status] : []
            )
            .at(-1),
        CHILD_WAIT
      )
      .toBe('error')
    expect(attempts).toBe(1)
    const view = childTimeline(input.sessionId, 'spawn')!
    await connection.drainChildWrites()
    const saved = savedChildView(contexts.context(view.snapshot().contextId)).messages
    const errors = saved.flatMap((message) => message.parts.filter((part) => part.type === 'data-error'))
    expect(errors).toHaveLength(1)
    expect(errors[0].data.message).toBe('429: CONCURRENCY_LIMITED')
  })

  it('streams child text and tool progress after the parent finishes', async () => {
    let root = ''
    const toolName = process.platform === 'win32' ? 'powershell' : 'bash'
    const releaseTool = join(directory, 'release-tool')
    const command =
      toolName === 'powershell'
        ? "[Console]::Write('TOOL-FIRST'); while (!(Test-Path -LiteralPath release-tool)) { Start-Sleep -Milliseconds 50 }; [Console]::Write('TOOL-LAST')"
        : "printf 'TOOL-FIRST'; while [ ! -f release-tool ]; do /bin/sleep 0.05; done; printf 'TOOL-LAST'"
    script = respondingModel((call) => {
      root ||= call.sessionId!
      if (call.sessionId !== root)
        return assistantReply([toolCallPart('child-shell', toolName, { command })], 'toolUse')
      if (!call.messages.some((entry) => entry.role === 'toolResult'))
        return assistantReply(
          [toolCallPart('spawn', 'subagent', { description: 'streaming child', prompt: 'work', background: true })],
          'toolUse'
        )
      return assistantReply('parent done')
    })
    const fallback = script.model
    let append!: () => void
    let finish!: () => void
    script.model = (model, context, options) => {
      if (
        !root ||
        options?.sessionId === root ||
        !context.messages.some((entry) => entry.role === 'toolResult' && entry.toolCallId === 'child-shell')
      )
        return fallback(model, context, options)
      const stream = createAssistantMessageEventStream()
      const partial = { ...assistantReply('child prefix'), model: model.id, api: model.api, provider: model.provider }
      stream.push({ type: 'start', partial })
      stream.push({ type: 'text_delta', contentIndex: 0, delta: 'child prefix', partial })
      append = () => {
        partial.content = [{ type: 'text', text: 'child prefix suffix' }]
        stream.push({ type: 'text_delta', contentIndex: 0, delta: ' suffix', partial })
      }
      const abort = () => {
        partial.stopReason = 'aborted'
        stream.push({ type: 'error', reason: 'aborted', error: partial })
        stream.end(partial)
      }
      options?.signal?.addEventListener('abort', abort, { once: true })
      finish = () => {
        options?.signal?.removeEventListener('abort', abort)
        stream.push({ type: 'done', reason: 'stop', message: partial })
        stream.end(partial)
      }
      return stream
    }
    const { connection, events } = await connect()
    await connection.send({ message: message('delegate') })
    await done(events, 10_000)
    const view = childTimeline(input.sessionId, 'spawn')
    expect(view).toBeDefined()
    const tool = () =>
      view!
        .snapshot()
        .messages.flatMap((message) => message.parts)
        .find((part) => part.type === 'dynamic-tool')
    await expect.poll(() => JSON.stringify(tool()?.output), { timeout: 10_000 }).toContain('TOOL-FIRST')
    expect(view!.snapshot().active).toBe(true)
    expect(tool()).toMatchObject({
      toolCallId: 'child-shell',
      toolName,
      state: 'output-available',
      preliminary: true,
      callProviderMetadata: { cherry: { transport: 'pi-agent' } }
    })
    expect(JSON.stringify(tool()?.output)).not.toContain('TOOL-LAST')

    writeFileSync(releaseTool, '')
    const answer = () =>
      view!
        .snapshot()
        .messages.find((message) =>
          message.parts.some((part) => part.type === 'text' && part.text.startsWith('child prefix'))
        )
    await expect.poll(answer).toMatchObject({
      metadata: { status: 'pending' },
      parts: expect.arrayContaining([{ type: 'text', text: 'child prefix', state: 'streaming' }])
    })
    const id = answer()!.id
    const [child] = await connection['childResources']()
    await child.projection.drain()
    vi.stubGlobal('window', { api: { ipcApi: { on: vi.fn(), request: vi.fn() } } })
    const ipc = projectionIpc()
    const store = new MessageProjectionService()
    const target = { kind: 'child' as const, sessionId: input.sessionId, toolCallId: 'spawn' }
    const stopRenderer = store.subscribe(target, () => {})
    const attach = ipc.attachments[0]
    const stopDelivery = view!.subscribe((update) => ipc.emit(attach.subscriptionId, update))
    attach.resolve(view!.snapshot())
    onTestFinished(() => {
      stopDelivery()
      stopRenderer()
      vi.unstubAllGlobals()
    })
    await expect
      .poll(() => {
        const current = store.getSnapshot(target).view
        return current?.kind === 'child' && current.active
      })
      .toBe(true)
    const row = store.getSnapshot(target).view!.messages.find((message) => message.id === id)!
    const partId = row.partIds![row.parts.findIndex((part) => part.type === 'text' && part.text === 'child prefix')]
    const reader = store.partsFor(target)
    const baseline = store.getSnapshot(target)
    const db = application.get('DbService')
    const stacks = new Set<string>()
    const getDb = db.getDb.bind(db)
    const read = vi.spyOn(db, 'getDb').mockImplementation(() => {
      stacks.add(new Error().stack!.split('\n').slice(2, 7).join('\n'))
      return getDb()
    })
    const writeStacks = new Set<string>()
    const withWriteTx = db.withWriteTx.bind(db)
    const write = vi.spyOn(db, 'withWriteTx').mockImplementation((tx) => {
      writeStacks.add(new Error().stack!.split('\n').slice(2, 8).join('\n'))
      return withWriteTx(tx)
    })
    const received = Promise.withResolvers<{ reads: string[]; writes: string[] }>()
    const stopPart = reader.subscribe(partId, () => {
      const part = reader.read(partId)
      if (part?.type === 'text' && part.text === 'child prefix suffix')
        received.resolve({ reads: [...stacks], writes: [...writeStacks] })
    })
    onTestFinished(stopPart)
    append()
    expect(await received.promise).toEqual({ reads: [], writes: [] })
    expect(store.getSnapshot(target)).toBe(baseline)
    read.mockRestore()
    write.mockRestore()
    await expect.poll(answer).toMatchObject({
      id,
      metadata: { status: 'pending' },
      parts: expect.arrayContaining([{ type: 'text', text: 'child prefix suffix', state: 'streaming' }])
    })
    expect(view!.snapshot().active).toBe(true)
    expect(JSON.stringify(tool()?.output)).toContain('TOOL-LAST')
    expect(tool()).toMatchObject({ preliminary: false })
    finish()
    await expect.poll(() => view!.snapshot().active).toBe(false)
    expect(answer()).toMatchObject({ id, metadata: { status: 'success' } })
    expect(text(events)).not.toContain('child prefix')
    expect(events.filter((event) => event.type === 'error')).toEqual([])
  })

  const finishedChild = async (childReply?: ReturnType<typeof gate>) => {
    let root = ''
    let childRuns = 0
    script = respondingModel((call) => {
      root ||= call.sessionId!
      if (call.sessionId !== root) {
        const reply = assistantReply(childRuns++ === 0 ? 'child first answer' : 'child continued answer')
        return childReply ? childReply.wait(reply) : reply
      }
      if (!call.messages.some((entry) => entry.role === 'toolResult'))
        return assistantReply(
          [
            toolCallPart('spawn', 'subagent', {
              description: 'research',
              prompt: 'child work',
              background: true,
              fork: false
            })
          ],
          'toolUse'
        )
      return assistantReply('parent done')
    })
    const { connection, events } = await connect()
    await connection.send({ message: message('delegate') })
    await done(events, CHILD_WAIT.timeout)
    return connection
  }

  it('reads a released child from SQLite and follows its next explicit command', async () => {
    const connection = await finishedChild()
    await expect
      .poll(() => [connection['releasedChildren'].size, connection['children'].size], CHILD_WAIT)
      .toEqual([1, 0])
    const view = childTimeline(input.sessionId, 'spawn')!
    await Promise.resolve()
    const updates: string[] = []
    view.subscribe((update) => updates.push(JSON.stringify(update)))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(view.snapshot().available).toBe(false)
    await connection.messageChild(view.snapshot().contextId, 'continue research')
    await expect.poll(() => updates.join(), CHILD_WAIT).toContain('child continued answer')
  })

  it('waits for the final flush of a releasing child before draining writes', async () => {
    const flushing = gate()
    const stop = ChildThreadProjection.prototype.stop
    let flushed = false
    vi.spyOn(ChildThreadProjection.prototype, 'stop').mockImplementationOnce(
      async function (this: ChildThreadProjection) {
        await flushing.wait(undefined)
        await stop.call(this)
        flushed = true
      }
    )
    let draining: Promise<void>
    let outcome: string
    try {
      const connection = await finishedChild()
      await flushing.reached
      expect([...connection['children'].values()].map(({ state }) => state)).toEqual(['releasing'])
      draining = connection.drainChildWrites()
      outcome = await drainOutcome(draining)
    } finally {
      flushing.open()
    }
    expect(outcome).toBe('still waiting for native writes')
    expect(await drainOutcome(draining)).toBe('drained')
    expect(flushed).toBe(true)
  }, 20_000)

  it('waits for archive acknowledgement when a child starts releasing during projection drain', async () => {
    const reply = gate()
    const terminal = gate()
    const acknowledgement = gate()
    let connection: PiDurableRuntimeConnection
    let draining: Promise<void>
    try {
      connection = await finishedChild(reply)
      const [child] = await connection['childResources']()
      const runState = child.handle.durable.runState.bind(child.handle.durable)
      vi.spyOn(child.handle.durable, 'runState').mockImplementation(async () => {
        const state = await runState()
        return state === 'running' || state === 'idle' ? state : terminal.wait(state)
      })
      const owner = connection['access']!.owner
      const acknowledgeChild = owner.acknowledgeChild.bind(owner)
      vi.spyOn(owner, 'acknowledgeChild').mockImplementationOnce(async (...args) => {
        await acknowledgement.wait(undefined)
        await acknowledgeChild(...args)
      })
      const observation = child.projection['observation']!
      const drain = observation.drain.bind(observation)
      const started = Promise.withResolvers<void>()
      vi.spyOn(observation, 'drain').mockImplementationOnce(() => {
        started.resolve()
        return drain()
      })

      reply.open()
      expect(await drainOutcome(terminal.reached), 'terminal observation reached').toBe('drained')
      draining = connection.drainChildWrites()
      expect(await drainOutcome(started.promise), 'child observation drain started').toBe('drained')
      expect([...connection['children'].values()].map(({ state }) => state)).toEqual(['attached'])
      terminal.open()
      expect(await drainOutcome(acknowledgement.reached), 'archive acknowledgement reached').toBe('drained')
      expect([...connection['children'].values()].map(({ state }) => state)).toEqual(['releasing'])
      expect(await drainOutcome(draining)).toBe('still waiting for native writes')
    } finally {
      reply.open()
      terminal.open()
      acknowledgement.open()
    }
    expect(await drainOutcome(draining)).toBe('drained')
    expect(connection['children'].size).toBe(0)
  }, 25_000)

  // Catches close skipping a finished child whose release flush failed while close waited for it.
  it('flushes a finished child on close after its release flush fails', async () => {
    const flushing = gate()
    vi.spyOn(ChildThreadProjection.prototype, 'stop').mockImplementationOnce(async () => {
      await flushing.wait(undefined)
      throw new Error('archive temporarily unavailable')
    })
    const connection = await finishedChild()
    await flushing.reached
    const view = childTimeline(input.sessionId, 'spawn')!
    const closing = connection.close()
    await new Promise((resolve) => setTimeout(resolve, 20))
    flushing.open()
    await closing
    expect(view.snapshot().available).toBe(false)
  })

  // Catches a failed release handing its half-closed connection to the next connect.
  it.each([
    [
      'owner shutdown',
      (connection: PiDurableRuntimeConnection) =>
        vi.spyOn(connection['access']!.owner, 'shutdown').mockRejectedValueOnce(new Error('release failed'))
    ],
    [
      'access flush',
      () =>
        vi.spyOn(toolApprovalRegistry, 'abort').mockImplementationOnce(() => {
          throw new Error('release failed')
        })
    ]
  ] as const)('reopens a working connection after %s fails during close', async (_, failRelease) => {
    const first = await connect()
    failRelease(first.connection)
    await expect(first.connection.close()).rejects.toThrow('release failed')

    const second = await connect()
    expect(second.connection).not.toBe(first.connection)
    const prompt = message('After failed close')
    await second.connection.send({ message: prompt, context: await readSessionHistory(input.sessionId, prompt.id) })
    await savedAnswer(second)
  })

  it('rejects reconnect while a failed release keeps failing', async () => {
    const first = await connect()
    const shutdown = vi
      .spyOn(first.connection['access']!.owner, 'shutdown')
      .mockRejectedValue(new Error('release failed'))
    try {
      await expect(first.connection.close()).rejects.toThrow('release failed')
      await expect(driver.connect(input)).rejects.toThrow('release failed')
    } finally {
      shutdown.mockRestore()
    }
  })

  // Catches a sibling connect queued behind a release that stopped the shared owner and then failed its flush.
  it('opens a sibling context after a queued release stops the owner and fails its flush', async () => {
    sharedHosts()
    const parent = await connect()
    await parent.connection.send({ message: message('remember original') })
    const answer = await savedAnswer(parent)
    const forkId = await new AgentSessionForkOperations().fork(input.sessionId, answer.id)
    vi.spyOn(toolApprovalRegistry, 'abort').mockImplementationOnce(() => {
      throw new Error('release failed')
    })
    const closing = expect(parent.connection.close()).rejects.toThrow('release failed')
    const parentSessionId = input.sessionId
    const retryClose = vi.fn(async (connection: AgentRuntimeConnection) => connection.close())
    input = { ...input, sessionId: forkId, retryClose }
    const child = await connect()
    await closing
    expect(retryClose).toHaveBeenLastCalledWith(parent.connection, parentSessionId)

    setScript([assistantReply('fork answer')])
    await child.connection.send({ message: message('fork followup') })
    await done(child.events)
    expect(text(child.events)).toContain('fork answer')
    expect(child.events.filter((event) => event.type === 'error')).toEqual([])
  })

  it.each(['shutdown', 'stop'] as const)('distinguishes %s from durable cancellation', async (action) => {
    const held = gate()
    script = respondingModel(() => held.wait(assistantReply('unfinished')))
    const first = await connect()
    const user = message('work')
    await first.connection.send({ message: user })
    await held.reached
    if (action === 'stop') await first.connection.interrupt()
    await first.connection.close()
    setScript([assistantReply('recovered answer')])
    const reopened = await connect()
    if (action === 'shutdown') {
      await done(reopened.events)
      expect(text(reopened.events)).toBe('recovered answer')
    } else {
      await reopened.connection.close()
      expect(script.calls).toHaveLength(0)
      expect(first.nativeInputs.some((state) => state.inputId === user.id && state.outcome === 'aborted')).toBe(true)
    }
  })

  it('reports a stop that Durable records before close as a paused turn, not a failure', async () => {
    const held = gate()
    script = respondingModel(() => held.wait(assistantReply('unfinished')))
    const { connection, events, nativeInputs } = await connect()
    const user = message('work')
    await connection.send({ message: user })
    await held.reached
    await connection.interrupt()
    await done(events)

    expect(nativeInputs.some((state) => state.inputId === user.id && state.outcome === 'aborted')).toBe(true)
    expect(events.filter((event) => event.type === 'error')).toEqual([])
    expect(events.filter((event) => event.type === 'turn-complete')).toMatchObject([
      { status: 'paused', nativeRun: { inputs: [{ inputId: user.id, outcome: 'aborted' }] } }
    ])
  })

  it('keeps the access open after Stop, ends running background children and answers the next message', async () => {
    const child = gate()
    const parent = gate()
    let root = ''
    script = respondingModel((call) => {
      root ||= call.sessionId!
      if (call.sessionId !== root) return child.wait(assistantReply('child output'))
      if (JSON.stringify(call.messages.findLast((entry) => entry.role === 'user')).includes('next'))
        return assistantReply('next answer')
      if (!call.messages.some((entry) => entry.role === 'toolResult'))
        return assistantReply(
          [toolCallPart('spawn', 'subagent', { description: 'stop me', prompt: 'work', background: true })],
          'toolUse'
        )
      return parent.wait(assistantReply('unfinished'))
    })
    const { connection, events } = await connect()
    await connection.send({ message: message('delegate') })
    await Promise.all([child.reached, parent.reached])
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === 'background-task-event' && event.data.isBackgrounded && event.data.status === 'in_progress'
        )
      )
      .toBe(true)

    await connection.interrupt()
    await expect.poll(() => events.some((event) => event.type === 'stop-confirmed')).toBe(true)
    expect(events.filter((event) => event.type === 'turn-complete').map((event) => event.status)).toEqual(['paused'])
    expect(script.calls.find((call) => call.sessionId !== root)?.signal?.aborted).toBe(true)

    await connection.send({ message: message('next') })
    await expect.poll(() => events.filter((event) => event.type === 'turn-complete').length).toBe(2)
    expect(text(events)).toContain('next answer')
    expect(events.filter((event) => event.type === 'error')).toEqual([])
  })

  it('resynchronizes a failed child projection without closing the root access', async () => {
    const answering = gate()
    let root = ''
    script = respondingModel((call) => {
      root ||= call.sessionId!
      if (call.sessionId !== root) return answering.wait(assistantReply('Final child output'))
      if (JSON.stringify(call.messages.findLast((entry) => entry.role === 'user')).includes('again'))
        return assistantReply('root still open')
      if (!call.messages.some((entry) => entry.role === 'toolResult'))
        return assistantReply(
          [toolCallPart('spawn', 'subagent', { description: 'fault', prompt: 'work', background: true })],
          'toolUse'
        )
      return assistantReply('Parent finished')
    })
    const { connection, events } = await connect()
    await connection.send({ message: message('delegate') })
    await answering.reached
    await done(events)
    const view = childTimeline(input.sessionId, 'spawn')!
    const [child] = (
      connection as unknown as {
        children: Map<string, { resource: { projection: { projection: ThreadMessageProjection } } }>
      }
    ).children.values()
    const childMessages = child.resource.projection.projection
    const accept = ThreadMessageProjection.prototype.accept
    let failed = false
    const fault = vi.spyOn(ThreadMessageProjection.prototype, 'accept').mockImplementation(async function (
      this: ThreadMessageProjection,
      ...args
    ) {
      if (!failed && this === childMessages && JSON.stringify(args).includes('Final child output')) {
        failed = true
        throw new Error('injected child projection fault')
      }
      return accept.apply(this, args)
    })
    try {
      answering.open()
      await expect.poll(() => failed).toBe(true)
      await connection.drainChildWrites()
      expect(JSON.stringify(savedChildView(contexts.context(view.snapshot().contextId)).messages)).toContain(
        'Final child output'
      )
    } finally {
      answering.open()
      fault.mockRestore()
    }

    await connection.send({ message: message('again') })
    await expect.poll(() => text(events)).toContain('root still open')
    expect(events.filter((event) => event.type === 'error')).toEqual([])
  })

  it('resynchronizes the root projection after an observation overflow without ending the turn', async () => {
    const held = gate()
    const observer = gate()
    script = respondingModel((call) => {
      const last = JSON.stringify(call.messages.findLast((entry) => entry.role === 'user'))
      const queued = /queued-(\d+)/.exec(last)
      return queued ? assistantReply(`answer-${queued[1]} `) : held.wait(assistantReply('first '))
    })
    const { connection, events } = await connect()
    await connection.send({ message: message('first') })
    await held.reached
    const observe = connection['onObservation'].bind(connection)
    const delivered: DurableObservation['events'][number][] = []
    connection['onObservation'] = async (batch) => {
      await observer.wait(undefined)
      delivered.push(...batch.events)
      observe(batch)
    }
    const queued = [message('queued-0'), message('queued-1')]
    const rootFeed = Promise.withResolvers<ThreadFeed>()
    const publish = ThreadFeed.prototype.publish
    const publisher = vi.spyOn(ThreadFeed.prototype, 'publish').mockImplementation(function (this: ThreadFeed, event) {
      const result = publish.call(this, event)
      if (event.type === 'input.changed' && event.input.inputId === queued[0].id) rootFeed.resolve(this)
      return result
    })
    try {
      for (const user of queued) {
        await expect(submitBusy(connection, 'followUp', user)).resolves.toMatchObject({ status: 'acknowledged' })
      }
      await observer.reached
      const feed = await rootFeed.promise
      const { activity } = feed.snapshot
      // Fill the real observation buffer without persisting unrelated inputs.
      for (let index = 0; index < 101; index++) feed.publish({ type: 'activity.changed', activity })
      observer.open()
      await expect
        .poll(() => delivered)
        .toEqual(
          expect.arrayContaining([
            { type: 'gap', reason: 'overflow' },
            expect.objectContaining({
              type: 'snapshot',
              inputs: expect.arrayContaining(queued.map(({ id }) => expect.objectContaining({ inputId: id })))
            })
          ])
        )
      expect(events.some(({ type }) => type === 'turn-complete')).toBe(false)
      held.open()

      await expect.poll(() => text(events), CHILD_WAIT).toContain('answer-1 ')
      await connection.interrupt()
      await done(events, CHILD_WAIT.timeout)
      expect(text(events)).toContain('first answer-0 answer-1 ')
      expect(events.filter((event) => event.type === 'error')).toEqual([])
    } finally {
      observer.open()
      held.open()
      publisher.mockRestore()
    }
  })

  it('keeps the turn and the access when the Durable backend reports a diagnostic', async () => {
    const held = gate()
    script = respondingModel((call) =>
      JSON.stringify(call.messages.findLast((entry) => entry.role === 'user')).includes('again')
        ? assistantReply('still open')
        : held.wait(assistantReply('finished'))
    )
    const { connection, events } = await connect()
    await connection.send({ message: message('work') })
    await held.reached
    mocks.backendError!(new Error('injected backend diagnostic'))
    held.open()
    await done(events)
    expect(text(events)).toContain('finished')

    await connection.send({ message: message('again') })
    await expect.poll(() => text(events)).toContain('still open')
    expect(events.filter((event) => event.type === 'error')).toEqual([])
  })

  it('persists cancellation during a native tool and does not continue after reopen', async () => {
    const tool = process.platform === 'win32' ? 'powershell' : 'bash'
    const command =
      tool === 'powershell'
        ? 'Set-Content -LiteralPath started.txt -Value ready; Start-Sleep -Seconds 30; Set-Content -LiteralPath completed.txt -Value late'
        : 'echo ready > started.txt; /bin/sleep 30; echo late > completed.txt'
    setScript([assistantReply([toolCallPart(tool, tool, { command })], 'toolUse'), assistantReply('must not run')])
    const { connection, events, nativeInputs } = await connect()
    const user = message('run a tool')
    await connection.send({ message: user })
    await expect.poll(() => existsSync(join(directory, 'started.txt')), { timeout: 10_000 }).toBe(true)
    await connection.interrupt()
    await connection.close()
    expect(nativeInputs.some((state) => state.inputId === user.id && state.outcome === 'aborted')).toBe(true)
    expect(existsSync(join(directory, 'completed.txt'))).toBe(false)
    expect(text(events)).not.toContain('must not run')
    setScript([assistantReply('must not resume')])
    const reopened = await connect()
    await reopened.connection.close()
    expect(script.calls).toHaveLength(0)
  })

  it.each(['stop', 'length', 'error', 'aborted'] as const)(
    'repairs the original Run from its archived %s answer without opening a connection',
    async (reason) => {
      const held = gate()
      if (reason === 'aborted') script = respondingModel(() => held.wait(assistantReply('never published')))
      else setScript([assistantReply('Complete native text', reason)])
      const { connection, events } = await connect()
      const original = message('finish this reply')
      const run = messages.saveMessage({
        sessionId: input.sessionId,
        parentId: original.id,
        message: { role: 'assistant', status: 'pending', data: { parts: [{ type: 'text', text: 'partial' }] } }
      })
      const partId = messages.getStoredMessagePartFacts(input.sessionId, run.id)[0].partId
      await connection.send({ message: original })
      if (reason === 'aborted') {
        await held.reached
        await connection.interrupt()
      }
      await done(events)
      await connection.close()
      dbh.db
        .update(agentSessionMessageTable)
        .set({ pos: null })
        .where(eq(agentSessionMessageTable.id, original.id))
        .run()
      setScript([assistantReply('unexpected duplicate request')])
      BaseService.resetInstances()
      const service = new AgentSessionRuntimeService()
      const restored: string[] = []
      service.onTurnTerminal((event) => restored.push(event.assistantMessageId))
      await service._doInit()
      await service._doAllReady()
      await service.recoverPendingReplies({ sessionId: input.sessionId, runId: run.id })
      await service._doDestroy()
      const row = messages.getSessionMessage(input.sessionId, run.id)
      expect(row.status).toBe(reason === 'stop' ? 'success' : reason === 'aborted' ? 'paused' : 'error')
      const prefix = messages.readForkPrefixTx(dbh.db, input.sessionId, run.id)!
      expect(prefix.map((row) => row.id)).toContain(original.id)
      const recovered = prefix.find((row) => row.id === run.id)!
      if (reason === 'stop') {
        expect(recovered.forkAnchor).toMatchObject({
          checkpoint: { runtime: 'pi-durable', entryId: expect.any(String) }
        })
        expect(messages.getLastRuntimeResumeToken(input.sessionId)).toBeTruthy()
      } else expect(recovered.forkAnchor).toBeUndefined()
      expect(row.data.parts?.[0]).toMatchObject({
        type: 'text',
        text: reason === 'aborted' ? 'partial' : 'Complete native text'
      })
      if (reason === 'length')
        expect(row.data.parts).toContainEqual(
          expect.objectContaining({
            type: 'data-error',
            data: expect.objectContaining({ i18nKey: 'output_token_limit_reached', finishReason: 'length' })
          })
        )
      expect(messages.getStoredMessagePartFacts(input.sessionId, run.id)[0].partId).toBe(partId)
      expect(restored).toEqual([run.id])
      expect(script.calls).toHaveLength(0)
    }
  )

  it('interrupts a delivery lost between local binding and native submission and starts the next request', async () => {
    sharedHosts()
    const { connection } = await connect()
    const { sessionId, agentId } = input
    const sender = uuid()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sender, agentId, workspaceId: snapshot.session.workspace.id, name: 'Sender', orderKey: 'a1' })
      .run()
    const target = {
      senderAgentId: agentId,
      senderSessionId: sender,
      receiverSessionId: sessionId,
      replyPolicy: 'none' as const
    }
    const first = messages.acceptSessionDelivery({ ...target, content: 'first delivery' })
    const run = messages.saveMessage({
      sessionId,
      parentId: first.id,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    messages.transitionSessionDelivery(sessionId, first.id, 'delivering', { expected: ['accepted'], turnRef: run.id })
    prepareNativeSubmission(sessionId, first.id, connection.contextId!)
    await connection.close()
    const next = messages.acceptSessionDelivery({ ...target, content: 'next delivery' })
    BaseService.resetInstances()
    const runtime = new AgentSessionRuntimeService()
    const deliveries = new AgentSessionDeliveryService()
    let submitting = true
    let sent: string | undefined
    MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
    MockApplicationUtils.setService('AiStreamManager', {
      hasLiveStream: () => false,
      hasTerminalPersistenceInFlight: () => false,
      hasUnsettledTopicWork: () => submitting,
      withDispatchLock: (_topic: string, action: () => Promise<void>) => action(),
      whenTerminalDispatchSettled: async () => {},
      send: ({ models }: { models: { request: { messages: { id: string }[] } }[] }) => {
        sent = models[0].request.messages[0].id
      }
    })
    try {
      await deliveries._doInit()
      await deliveries.drainSessionQueues([sessionId])
      expect(messages.getSessionMessage(sessionId, run.id).status).toBe('pending')
      submitting = false
      deliveries.kick(sessionId)
      await deliveries.drainSessionQueues([sessionId])
      expect(messages.getSessionMessage(sessionId, run.id).status).toBe('paused')
      expect(messages.getSessionMessage(sessionId, first.id).delivery).toMatchObject({
        status: 'consumed',
        outcome: 'interrupted'
      })
      expect(messages.getSessionMessage(sessionId, next.id).delivery?.status).toBe('delivering')
      expect(sent).toBe(next.id)
    } finally {
      await deliveries._doStop()
      await runtime._doDestroy()
      MockApplicationUtils.resetServices()
    }
  })

  it.each(['completed', 'aborted'] as const)(
    'reconciles a paused delivery against its original %s native input after restart',
    async (outcome) => {
      const held = gate()
      if (outcome === 'aborted') script = respondingModel(() => held.wait(assistantReply('must not complete')))
      else setScript([assistantReply('Archived answer')])
      const { connection, events } = await connect()
      const { sessionId, agentId } = input
      const sender = uuid()
      dbh.db
        .insert(agentSessionTable)
        .values({ id: sender, agentId, workspaceId: snapshot.session.workspace.id, name: 'Sender', orderKey: 'a1' })
        .run()
      const request = messages.acceptSessionDelivery({
        senderAgentId: agentId,
        senderSessionId: sender,
        receiverSessionId: sessionId,
        replyPolicy: 'completion',
        content: 'Work in progress'
      })
      const reply = messages.saveMessage({
        sessionId,
        parentId: request.id,
        message: { role: 'assistant', status: 'paused', data: { parts: [{ type: 'text', text: 'Partial' }] } }
      })
      messages.linkReply(sessionId, [request.id], reply.id)
      dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, sessionId, request.id, reply.id))
      await connection.send({ message: request })
      if (outcome === 'aborted') {
        await held.reached
        await connection.interrupt()
      }
      await done(events)
      await connection.close()
      setScript([assistantReply('must not repeat this delivery')])

      BaseService.resetInstances()
      const runtime = new AgentSessionRuntimeService()
      const deliveries = new AgentSessionDeliveryService()
      MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
      MockApplicationUtils.setService('AiStreamManager', {
        hasLiveStream: (topicId: string) => topicId === `agent-session:${sender}`,
        hasTerminalPersistenceInFlight: () => false,
        hasUnsettledTopicWork: () => false,
        whenTerminalDispatchSettled: async () => {},
        withDispatchLock: (_topic: string, action: () => Promise<void>) => action()
      })
      const receipts = () =>
        messages
          .listSessionDeliveries({ sessionId: sender, requestId: request.id })
          .filter(({ delivery }) => delivery?.inReplyTo === request.id)
      try {
        await deliveries._doInit()
        expect(receipts()).toEqual([])
        expect(messages.getSessionMessage(sessionId, request.id).delivery?.status).toBe('delivering')
        deliveries.kick(sessionId)
        await deliveries.drainSessionQueues([sessionId, sender])
        deliveries.kick(sessionId)
        await deliveries.drainSessionQueues([sessionId, sender])

        const expected = outcome === 'completed' ? 'success' : 'interrupted'
        expect(messages.getSessionMessage(sessionId, request.id).delivery).toMatchObject({
          status: 'consumed',
          outcome: expected
        })
        expect(receipts()).toMatchObject([{ delivery: { outcome: expected, sourceMessageId: reply.id } }])
        expect(messages.getSessionMessage(sessionId, reply.id)).toMatchObject({
          status: outcome === 'completed' ? 'success' : 'paused',
          data: { parts: [{ type: 'text', text: outcome === 'completed' ? 'Archived answer' : 'Partial' }] }
        })
        expect(script.calls).toHaveLength(0)
      } finally {
        await deliveries._doStop()
        await runtime._doDestroy()
        MockApplicationUtils.resetServices()
      }
    }
  )

  it('recovers a completed tool into its original part and stores the full result before publishing', async () => {
    const text = 'native tool output '.repeat(2050) + 'end of tool result'
    writeFileSync(join(directory, 'tool-result.txt'), text)
    setScript([
      assistantReply([toolCallPart('reading', 'read', { path: 'tool-result.txt' })], 'toolUse'),
      assistantReply('Read complete')
    ])
    const { connection, events } = await connect()
    const question = message('Read the tool result')
    const { sessionId } = input
    const partId = uuid()
    const run = messages.saveMessage({
      sessionId,
      parentId: question.id,
      partIds: [partId],
      positions: new Map([[partId, 42]]),
      message: {
        role: 'assistant',
        status: 'pending',
        data: {
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'read',
              toolCallId: 'reading',
              state: 'input-available',
              input: { path: 'tool-result.txt' }
            }
          ]
        }
      }
    })
    const [original] = messages.getStoredMessagePartFacts(sessionId, run.id)
    await connection.send({ message: question })
    await done(events)
    await connection.close()
    setScript([assistantReply('unexpected second request')])
    const published: string[] = []
    const { recoverDurableReplies } = await import('./recoverDurableReplies')
    await recoverDurableReplies((event) => {
      const result = messages.getSessionToolOutput(sessionId, event.assistantMessageId, 'reading')
      if (result.found) published.push(JSON.stringify(result.output))
    })
    expect(published).toHaveLength(1)
    expect(published[0]).toContain(text)
    const [tool] = messages.getStoredMessagePartFacts(sessionId, run.id)
    expect([tool.partId, tool.pos]).toEqual([original.partId, original.pos])
    expect(messages.getSessionMessage(sessionId, run.id).status).toBe('success')
    expect(script.calls).toHaveLength(0)
  })

  it.each(['placed', 'answered', 'edited'])('recovers a %s follow-up when Main missed its placement', async (state) => {
    const first = gate()
    const second = gate()
    script = respondingModel((call) => {
      const last = JSON.stringify(call.messages.findLast((entry) => entry.role === 'user'))
      return last.includes('second')
        ? second.wait(assistantReply('second answer'))
        : first.wait(assistantReply('first answer'))
    })
    const { connection, handle } = await connect()
    try {
      await connection.send({ message: message('first') })
      await first.reached
      const { sessionId } = input
      const previousParts = [{ type: 'text' as const, text: 'before edit' }]
      const fileEntryId = uuid()
      const managedRefs = () =>
        dbh.db
          .select()
          .from(agentSessionMessageFileRefTable)
          .where(eq(agentSessionMessageFileRefTable.fileEntryId, fileEntryId))
          .all()
      const editParts = [
        { type: 'text' as const, text: 'second' },
        {
          type: 'file' as const,
          mediaType: 'text/plain',
          filename: 'recovered.txt',
          providerMetadata: { cherry: { fileEntryId } },
          url: pathToFileURL(join(directory, 'recovered.txt')).href
        }
      ]
      writeFileSync(join(directory, 'recovered.txt'), 'Restored attachment')
      const queued = messages.saveMessage({
        sessionId,
        stageFollowup: true,
        message: { role: 'user', data: { parts: state === 'edited' ? previousParts : editParts.slice(0, 1) } }
      })
      await submitBusy(connection, 'followUp', queued)
      await expect.poll(() => handle.durable.followups().map(({ inputId }) => inputId)).toEqual([queued.id])
      if (state === 'edited') {
        dbh.db
          .insert(fileEntryTable)
          .values({
            id: fileEntryId,
            origin: 'internal',
            name: 'recovered',
            ext: 'txt',
            size: 19,
            cleanupPolicy: 'delete_when_unreferenced'
          })
          .run()
        const contextId = connection.contextId!
        expect(messages.protectNativeFollowupFiles(sessionId, contextId, queued.id, editParts)).toBe(true)
        expect(managedRefs()).toEqual([expect.objectContaining({ sourceId: queued.id })])
        mocks.skipFollowupProjection = true
        const hold = { token: uuid(), owner: 'editor' }
        expect(
          await handle.durable.changeFollowups({
            type: 'begin-edit',
            inputId: queued.id,
            revision: 0,
            hold,
            isOwnerLive: (id) => id === hold.owner
          })
        ).toBe(true)
        expect(
          await handle.durable.changeFollowups({
            type: 'edit',
            inputId: queued.id,
            revision: 0,
            hold,
            content: 'second with recovered.txt',
            parts: JSON.stringify(editParts)
          })
        ).toBe(true)
        expect(messages.getSessionMessage(sessionId, queued.id).data.parts).toEqual(previousParts)
      }
      const [{ readFollowupProjections }, { recoverDurableFollowups, recoverDurableReplies }] = await Promise.all([
        import('@cherrystudio/agent-runtime-pi-durable'),
        import('./recoverDurableReplies')
      ])
      const context = contexts.context(connection.contextId!)
      const backend = contexts.durableStore(context.durableStoreId!)
      const thread = Number(context.nativeThreadId) as ConversationId
      const stored = async <T>(read: (storage: Awaited<ReturnType<typeof openDurableStorage>>) => Promise<T>) => {
        const storage = await openDurableStorage(backend, 'ro')
        try {
          return await read(storage)
        } finally {
          await storage.close(BACKGROUND_CONTEXT)
        }
      }
      expect(await stored(readFollowupProjections)).toEqual([{ threadId: context.nativeThreadId, inputId: queued.id }])
      const recover = () => stored((storage) => recoverDurableFollowups(backend.id, storage, () => true))
      expect((await recover()).acknowledged).toEqual([])
      expect(messages.listSessionMessages(sessionId).items.some(({ id }) => id === queued.id)).toBe(false)

      first.open()
      await second.reached
      if (state === 'placed') {
        expect((await recover()).acknowledged).toHaveLength(1)
        expect(messages.replyTo(sessionId, queued.id)?.status).toBe('pending')
      }
      second.open()
      await expect
        .poll(() =>
          stored(async (storage) => (await storage.submissionByRequest(thread, queued.id, BACKGROUND_CONTEXT))?.status)
        )
        .toBe('done')
      await connection.close()
      expect(contexts.durableStore(backend.id).needsRecoveryCheck).toBe(true)
      if (state === 'edited') {
        expect(messages.getSessionMessage(sessionId, queued.id).data.parts).toEqual(previousParts)
      }
      mocks.skipFollowupProjection = false
      const restarted = new PiDurableRuntimeDriver(undefined, (scope) =>
        recoverDurableReplies(() => {}, undefined, scope)
      )
      await restarted.recoverWork()
      const reply = messages.replyTo(sessionId, queued.id)!
      expect(reply.status).toBe('success')
      expect(messages.getSessionMessage(sessionId, reply.id).data.parts).toContainEqual(
        expect.objectContaining({ type: 'text', text: 'second answer' })
      )
      if (state === 'edited') {
        expect(messages.getSessionMessage(sessionId, queued.id).data.parts).toEqual(editParts)
        expect(managedRefs()).toEqual([expect.objectContaining({ sourceId: queued.id })])
      }
      expect(await stored(readFollowupProjections)).toEqual([])
      expect(contexts.durableStore(backend.id).needsRecoveryCheck).toBe(false)
      await restarted.recoverWork()
      if (state === 'edited') expect(messages.getSessionMessage(sessionId, queued.id).data.parts).toEqual(editParts)
      expect(
        messages
          .listSessionMessages(sessionId)
          .items.filter(({ role }) => role === 'assistant')
          .map(({ id }) => id)
      ).toEqual([reply.id])
    } finally {
      mocks.skipFollowupProjection = false
      first.open()
      second.open()
    }
  })

  it('leaves an ambiguous legacy sibling pending on native reply recovery', async () => {
    const { connection, events } = await connect()
    const question = message('Answer my first request')
    await connection.send({ message: question })
    await done(events)
    await connection.close()
    const sessionId = input.sessionId
    const parentId = question.id
    messages.saveMessage({
      sessionId,
      parentId,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Hello world' }] } }
    })
    const sibling = messages.saveMessage({
      sessionId,
      parentId,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    const terminalIds: string[] = []
    const { recoverDurableReplies } = await import('./recoverDurableReplies')
    await recoverDurableReplies((event) => terminalIds.push(event.assistantMessageId))
    expect(messages.getSessionMessage(sessionId, sibling.id)).toMatchObject({
      status: 'pending',
      data: { parts: [] }
    })
    expect(terminalIds).toEqual([])
    expect(script.calls).toHaveLength(1)
  })

  it('identifies an active recovered input before publishing its first content', async () => {
    const { connection, events } = await connect()
    const context = prepareDurableBranch(input.sessionId)
    const user = message('interrupted before first output')
    prepareNativeSubmission(input.sessionId, user.id, context.id)
    const observer = connection as unknown as { onObservation(batch: DurableObservation): Promise<void> }
    await observer.onObservation({
      backgroundResults: { status: 'confirmed', value: { active: false, pending: [], notification: [] } },
      events: [
        {
          type: 'snapshot',
          messages: [],
          get inputs(): never {
            throw new Error('Replayed historical inputs')
          },
          activity: { state: 'active' }
        }
      ],
      resumedInput: runtimeId(user.id),
      aliases: {},
      live: []
    })
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === 'autonomous-turn-state' && event.state === 'started' && event.recoveredInputId === user.id
        )
      )
      .toBe(true)
  })

  /** Answers each input by its text; `first` waits for the returned gate. */
  function answerByInput() {
    const held = gate()
    script = respondingModel((call) => {
      const last = JSON.stringify(call.messages.findLast((entry) => entry.role === 'user'))
      if (last.includes('second')) return assistantReply('second answer')
      return held.wait(assistantReply('first answer'))
    })
    return held
  }
  function projectionIndex(events: AgentRuntimeEvent[], value: string) {
    return events.findIndex(
      (event) =>
        event.type === 'message-projection' &&
        event.projection.messages.some((item) => JSON.stringify(item.parts).includes(value))
    )
  }

  // AC4: a follow-up must wait in Durable's queue and start its own reply after the answer before it.
  it('queues a message sent during a turn in Durable and announces it after the preceding answer', async () => {
    const held = answerByInput()
    const { connection, events, nativeInputs } = await connect()
    await connection.send({ message: message('first') })
    await held.reached
    const second = message('second')
    await expect(submitBusy(connection, 'followUp', second)).resolves.toMatchObject({ status: 'acknowledged' })
    await expect
      .poll(() => nativeInputs.some((state) => state.nativeInput && state.facts.includes('queued')))
      .toBe(true)
    held.open()
    await done(events)

    const boundaries = events.filter((event) => event.type === 'run-started')
    expect(boundaries).toEqual([expect.objectContaining({ inputIds: [second.id] })])
    const boundary = events.indexOf(boundaries[0])
    expect(projectionIndex(events, 'first answer')).toBeLessThan(boundary)
    expect(projectionIndex(events, 'second answer')).toBeGreaterThan(boundary)
    expect(nativeInputs.some((state) => state.inputId === second.id && state.outcome === 'completed')).toBe(true)
    expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(1)
    expect(events.filter((event) => event.type === 'error')).toEqual([])
  })

  it('refreshes plugin_context for native queued follow-ups at the run boundary without reconcile', async () => {
    const { buildAgentPrompt } = await vi.importActual<typeof AgentPrompt>('@main/ai/agents/prompt/buildAgentPrompt')
    mocks.prompt.mockImplementation(buildAgentPrompt)
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const initialTime = new Date(2026, 11, 14, 10, 0, 0)
    const laterTime = new Date(2026, 11, 14, 10, 5, 0)
    vi.setSystemTime(initialTime)

    let branch: string | null = 'feat/branch-a'
    await registerBranchContextPlugin(() => branch)
    snapshot.agent.instructions = 'Session opened at {{time}}.'

    const held = answerByInput()
    const { connection, events, nativeInputs } = await connect()
    await connection.send({ message: message('first') })
    await held.reached
    try {
      branch = 'feat/branch-b'
      vi.setSystemTime(laterTime)
      const second = message('second')
      await expect(submitBusy(connection, 'followUp', second)).resolves.toMatchObject({ status: 'acknowledged' })
      await expect
        .poll(() => nativeInputs.some((state) => state.nativeInput && state.facts.includes('queued')))
        .toBe(true)
    } finally {
      held.open()
    }
    await done(events)

    expect(script.calls).toHaveLength(2)
    expect(script.calls[0].systemPrompt).toContain('Current branch: feat/branch-a')
    expect(script.calls[0].systemPrompt).not.toContain('Current branch: feat/branch-b')
    expect(script.calls[1].systemPrompt).toContain('Current branch: feat/branch-b')
    expect(script.calls[1].systemPrompt).not.toContain('Current branch: feat/branch-a')
    expect(script.calls[1].systemPrompt).toContain(initialTime.toLocaleTimeString())
    expect(script.calls[1].systemPrompt).not.toContain(laterTime.toLocaleTimeString())
    expect(script.calls[1].systemPrompt).toContain('## Inline UI')
    expect(script.calls[1].systemPrompt).toContain('`mcp__gen_ui__render_ui`')
  })

  it('never collects or delivers plugin_context for sealed Agents across tool continuations and queued follow-ups', async () => {
    const { buildAgentPrompt } = await vi.importActual<typeof AgentPrompt>('@main/ai/agents/prompt/buildAgentPrompt')
    mocks.prompt.mockImplementation(buildAgentPrompt)

    const defaultGetPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.mocked(application.getPath).mockImplementation((key, file) =>
      key === 'feature.agents.builtin'
        ? join(process.cwd(), 'resources', 'builtin-agents', file ?? '')
        : defaultGetPath(key, file)
    )
    const defaults = loadBuiltinAgentDefaults('support', 'en-US')
    snapshot.agent = {
      ...snapshot.agent,
      ...defaults,
      configuration: { ...defaults.configuration, permission_mode: 'bypassPermissions' },
      disabledTools: [...(defaults.disabledTools ?? [])]
    }

    let branch: string | null = 'feat/branch-a'
    const providerSpy = await registerBranchContextPlugin(() => branch)
    MockApplicationUtils.setService('SandboxService', {
      probe: vi.fn(async () => ({ status: 'unavailable', checks: [], requirements: [], backend: null })),
      start: vi.fn()
    })

    writeFileSync(join(directory, 'note.txt'), 'support note')
    const held = gate()
    let modelCallIndex = 0
    script = respondingModel(async () => {
      modelCallIndex += 1
      if (modelCallIndex === 1) {
        return assistantReply([toolCallPart('read-1', 'read', { path: 'note.txt' })], 'toolUse')
      }
      if (modelCallIndex === 2) {
        return held.wait(assistantReply('Support reply 1'))
      }
      return assistantReply('Support reply 2')
    })

    const { connection, events, nativeInputs } = await connect()
    await connection.send({ message: message('first') })
    await held.reached
    try {
      branch = 'feat/branch-b'
      const second = message('second')
      await expect(submitBusy(connection, 'followUp', second)).resolves.toMatchObject({ status: 'acknowledged' })
      await expect
        .poll(() => nativeInputs.some((state) => state.nativeInput && state.facts.includes('queued')))
        .toBe(true)
    } finally {
      held.open()
    }
    await done(events)

    expect(script.calls).toHaveLength(3)
    expect(providerSpy).not.toHaveBeenCalled()
    for (const call of script.calls) {
      expect(call.systemPrompt).not.toContain('feat/branch-a')
      expect(call.systemPrompt).not.toContain('feat/branch-b')
      expect(call.systemPrompt).not.toContain('## Workspace Context from Plugins')
      for (const sys of call.messages.filter((m) => m.role === 'system')) {
        expect(Object.keys(sys.sections ?? {})).not.toContain('plugin_context')
      }
    }
  })

  it('edits a file-only queued input in place, retaining one attachment and replacing another', async () => {
    const held = answerByInput()
    const { connection, events, nativeInputs, handle } = await connect()
    const part = (filename: string) => {
      const path = join(directory, filename)
      writeFileSync(path, filename)
      return { type: 'file' as const, mediaType: 'text/plain', filename, url: pathToFileURL(path).href }
    }
    const retained = part('retained.txt')
    const removed = part('removed.txt')
    const added = part('added.txt')
    const caption = { type: 'text' as const, text: 'Read this second' }
    await connection.send({ message: message('first') })
    await held.reached
    const { sessionId } = input
    const queued = messages.saveMessage({
      sessionId,
      stageFollowup: true,
      message: { role: 'user', data: { parts: [retained, removed] } }
    })
    try {
      await expect(submitBusy(connection, 'followUp', queued)).resolves.toMatchObject({ status: 'acknowledged' })
      const before = handle.durable.followups()[0]
      const [retainedId, removedId] = readAgentSessionMessagePartIdsTx(dbh.db, queued.id)
      const token = uuid()
      const editor = { id: 'editor', isLive: (id: string) => id === 'editor' }
      await expect(
        connection.changeFollowups({ type: 'begin-edit', inputId: queued.id, revision: 0, token }, undefined, editor)
      ).resolves.toBe(true)
      await expect(
        connection.changeFollowups(
          { type: 'edit', inputId: queued.id, revision: 0, token, parts: [added, retained, caption] },
          undefined,
          editor
        )
      ).resolves.toBe(true)
      expect(handle.durable.followups()).toEqual([
        expect.objectContaining({ inputId: queued.id, submissionId: before.submissionId, revision: 1 })
      ])
      await expect(
        connection.changeFollowups(
          { type: 'edit', inputId: queued.id, revision: 0, token, parts: [removed] },
          undefined,
          editor
        )
      ).resolves.toBe(false)
      await expect(
        connection.changeFollowups(
          { type: 'edit', inputId: queued.id, revision: 1, token, parts: withKnowledgeScopePart([caption], [uuid()]) },
          undefined,
          editor
        )
      ).rejects.toMatchObject({ reason: 'input_unsupported' })
      expect(messages.getSessionMessage(sessionId, queued.id).data.parts).toEqual([added, retained, caption])
      const ids = readAgentSessionMessagePartIdsTx(dbh.db, queued.id)
      expect(ids[1]).toBe(retainedId)
      expect(ids).not.toContain(removedId)
    } finally {
      held.open()
    }
    await done(events)
    const request = JSON.stringify(script.calls.at(-1)?.messages.findLast((entry) => entry.role === 'user'))
    expect(request).toContain(caption.text)
    expect(request).toContain('retained.txt')
    expect(request).toContain('added.txt')
    expect(request).not.toContain('removed.txt')
    expect(text(events)).toContain('second answer')
    expect(nativeInputs.some((state) => state.inputId === queued.id && state.outcome === 'completed')).toBe(true)
  })

  it('reconciles omitted durable defaults without rebuilding', async () => {
    const { connection } = await connect()
    expect(
      await connection.reconcile({ modelId: input.modelId, reasoningEffort: 'default', serviceTier: 'standard' })
    ).toBe('current')
  })

  it.each(['followUp', 'steer'] as const)(
    'opens the new model once after quota failure with queued %s',
    async (kind) => {
      const held = gate()
      script = respondingModel(() => held.wait({ ...assistantReply('', 'error'), errorMessage: '429 QUOTA_EXHAUSTED' }))
      const { connection, events, nativeInputs } = await connect()
      const first = message('first')
      await connection.send({ message: first })
      await held.reached
      try {
        await expect(submitBusy(connection, kind, message('queued'))).resolves.toMatchObject({
          status: 'acknowledged'
        })
      } finally {
        held.open()
      }
      await done(events)
      expect(script.calls).toHaveLength(1)
      expect(nativeInputs.findLast((state) => state.inputId === first.id)).toMatchObject({
        outcome: 'failed',
        error: { message: '429 QUOTA_EXHAUSTED' }
      })
      const terminal = events.filter((event) => event.type === 'turn-complete' || event.type === 'error')
      expect(terminal).toMatchObject([
        { type: 'turn-complete', nativeRun: { inputs: [{ inputId: first.id, outcome: 'failed' }] } }
      ])
      expect(terminal[0]).not.toHaveProperty('status', 'paused')
      await connection.close()

      const replacement = 'test::replacement'
      input = { ...input, modelId: replacement, reasoningEffort: 'default', serviceTier: 'standard' }
      snapshot = { ...snapshot, model: { ...snapshot.model, id: replacement }, signature: 'replacement' }
      mocks.prompt.mockClear()
      mocks.mcpServers.mockClear()
      setScript([assistantReply('recovered answer'), assistantReply('queued answer')])
      const reopened = await connect()
      expect(reopened.connection.preparedFor?.(input)).toBe(true)
      await reopened.connection.send({ message: message('try again') })
      await done(reopened.events)
      expect(text(reopened.events)).toContain('recovered answer')
      expect(mocks.prompt).toHaveBeenCalledTimes(1)
      expect(mocks.mcpServers).toHaveBeenCalledTimes(1)
      expect(mocks.binding.mock.calls.at(-1)?.[0].modelId).toBe(replacement)
    }
  )

  it('reports a failed run while its follow-up stays queued', async () => {
    const held = gate()
    script = respondingModel(() =>
      held.wait({ ...assistantReply('', 'error'), errorMessage: '402 Insufficient Balance' })
    )
    const { connection, events, nativeInputs } = await connect()
    const first = message('first')
    await connection.send({ message: first })
    await held.reached
    const second = message('second')
    try {
      await expect(submitBusy(connection, 'followUp', second)).resolves.toMatchObject({ status: 'acknowledged' })
      await expect.poll(() => nativeInputs.findLast((state) => state.inputId === second.id)?.facts).toContain('queued')
    } finally {
      held.open()
    }

    await expect.poll(() => nativeInputs.findLast((state) => state.inputId === first.id)?.outcome).toBe('failed')
    await done(events)
    expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(1)
    expect(events.filter((event) => event.type === 'error')).toEqual([])
    expect(nativeInputs.findLast((state) => state.inputId === first.id)?.error?.message).toContain(
      '402 Insufficient Balance'
    )
    expect(nativeInputs.findLast((state) => state.inputId === second.id)).toMatchObject({
      facts: ['accepted', 'queued']
    })
    expect(events.some((event) => event.type === 'run-started')).toBe(false)
    expect(await drainOutcome(connection.drainChildWrites())).toBe('drained')
    await connection.close()

    const storeId = contexts.context(connection.contextId!).durableStoreId!
    contexts.markDurableStoreRecoveryCheck(storeId, true)
    mocks.capture.mockClear()
    await driver.recoverBackend(contexts.durableStore(storeId), new Set(), () => true)
    expect(mocks.capture).not.toHaveBeenCalled()
    const reopened = await connect()
    await expect(reopened.connection.lookupInput(reopened.connection.contextId!, second.id)).resolves.toMatchObject({
      status: 'confirmed',
      value: { found: true, input: { inputId: second.id, facts: ['accepted', 'queued'] } }
    })
    expect(script.calls).toHaveLength(1)
  })

  it('settles the failed reply from the retained boundary after observation overflow', async () => {
    const model = gate()
    const observer = gate()
    script = respondingModel(() =>
      model.wait({ ...assistantReply('', 'error'), errorMessage: '402 Insufficient Balance' })
    )
    const first = message('first')
    const queued = message('queued')
    const assistant = messages.saveMessage({
      sessionId: input.sessionId,
      parentId: first.id,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    const failed = Promise.withResolvers<ThreadFeed>()
    const publish = ThreadFeed.prototype.publish
    const publisher = vi.spyOn(ThreadFeed.prototype, 'publish').mockImplementation(function (this: ThreadFeed, event) {
      const result = publish.call(this, event)
      if (event.type === 'input.changed' && event.input.inputId === first.id && event.input.outcome === 'failed')
        failed.resolve(this)
      return result
    })
    const connected = Promise.withResolvers<PiDurableRuntimeConnection>()
    const connect = driver.connect.bind(driver)
    vi.spyOn(driver, 'connect').mockImplementation(async (request) => {
      const connection = await connect(request)
      connections.push(connection)
      connected.resolve(connection)
      return connection
    })
    BaseService.resetInstances()
    const service = new AgentSessionRuntimeService()
    try {
      await service._doInit()
      sharedHosts()
      const run = service.beginTurn({
        ...input,
        agentType: 'pi-durable',
        topicId: `agent-session:${input.sessionId}`,
        assistantMessageId: assistant.id,
        userMessage: first
      })
      const source = service.openTurnStream({
        sessionId: input.sessionId,
        turnId: run.turnId,
        signal: run.abortController.signal
      })
      const settled = pipeMessageStream(
        source,
        run.abortController.signal,
        { id: assistant.id, role: 'assistant' },
        () => {},
        () => {},
        () => {}
      )
      const connection = await connected.promise
      await model.reached
      const observe = connection['onObservation'].bind(connection)
      const delivered: DurableObservation['events'][number][] = []
      connection['onObservation'] = async (batch) => {
        await observer.wait(undefined)
        delivered.push(...batch.events)
        observe(batch)
      }
      await expect(submitBusy(connection, 'followUp', queued)).resolves.toMatchObject({ status: 'acknowledged' })
      await observer.reached
      model.open()
      const feed = await failed.promise
      for (let index = 0; index < 101; index++) feed.publish({ type: 'activity.changed', activity: { state: 'idle' } })
      observer.open()
      const result = await settled
      expect(delivered).toContainEqual({ type: 'gap', reason: 'overflow' })
      expect(
        delivered.some(
          (event) =>
            event.type === 'input.changed' && event.input.inputId === first.id && event.input.outcome === 'failed'
        )
      ).toBe(false)
      const error = result.threw?.error
      expect(error).toMatchObject({ message: expect.stringContaining('402 Insufficient Balance') })
      const failure = { status: 'error' as const, finalMessage: result.finalMessage, error: serializeError(error) }
      for (const listener of run.listeners) await listener.onError(failure, error)
      expect(messages.getSessionMessage(input.sessionId, assistant.id)).toMatchObject({
        status: 'error',
        data: {
          parts: expect.arrayContaining([
            expect.objectContaining({
              type: 'data-error',
              data: expect.objectContaining({ message: expect.stringContaining('402 Insufficient Balance') })
            })
          ])
        }
      })
      await expect(connection.lookupInput(connection.contextId!, queued.id)).resolves.toMatchObject({
        status: 'confirmed',
        value: { found: true, input: { inputId: queued.id, facts: ['accepted', 'queued'] } }
      })
      expect(script.calls).toHaveLength(1)
    } finally {
      observer.open()
      model.open()
      publisher.mockRestore()
      await service._doDestroy()
    }
  }, 20_000)

  function nativeInbox(connection: PiDurableRuntimeConnection) {
    const id = Number(contexts.context(connection.contextId!).nativeThreadId) as ConversationId
    return connection['runtime']!.durable.commit(
      async (tx) => copyJson(await tx.doc(InboxDoc, id)) as InboxState,
      BACKGROUND_CONTEXT
    )
  }

  async function drainOutcome(draining: Promise<void>, timeoutMs = 5_000) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        draining.then(() => 'drained'),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve('still waiting for native writes'), timeoutMs)
        })
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  it('drains after the preceding reply while a queued edit blocks two follow-ups', async () => {
    const held = answerByInput()
    const { connection, events, handle, nativeInputs } = await connect()
    const first = message('first')
    await connection.send({ message: first })
    await held.reached
    const [queued, behind] = ['original second', 'later second'].map((text) =>
      messages.saveMessage({
        sessionId: input.sessionId,
        stageFollowup: true,
        message: { role: 'user', data: { parts: [{ type: 'text', text }] } }
      })
    )
    const token = uuid()
    const editor = { id: 'editor', isLive: (id: string) => id === 'editor' }
    let draining: Promise<void>
    let inbox: Awaited<ReturnType<typeof nativeInbox>>
    try {
      await submitBusy(connection, 'followUp', queued)
      await submitBusy(connection, 'followUp', behind)
      await expect(
        connection.changeFollowups({ type: 'begin-edit', inputId: queued.id, revision: 0, token }, undefined, editor)
      ).resolves.toBe(true)
      inbox = await nativeInbox(connection)
      expect(inbox.followUpsDeferred).toBeUndefined()
      draining = connection.drainChildWrites()
      expect(await drainOutcome(draining, 25)).toBe('still waiting for native writes')
    } finally {
      held.open()
    }
    await done(events)
    expect(await drainOutcome(draining)).toBe('drained')
    expect(await nativeInbox(connection)).toEqual({ ...inbox, followUpsDeferred: true })
    expect(script.calls).toHaveLength(1)
    expect(handle.durable.followups()).toMatchObject([{ inputId: queued.id, editing: true }, { inputId: behind.id }])

    const settled = connection['runtime']!.settled()
    expect(await drainOutcome(settled, 25)).toBe('still waiting for native writes')
    const parts = [{ type: 'text' as const, text: 'edited second' }]
    await expect(
      connection.changeFollowups({ type: 'edit', inputId: queued.id, revision: 0, token, parts }, undefined, editor)
    ).resolves.toBe(true)
    expect(await drainOutcome(settled)).toBe('drained')
    await connection.drainChildWrites()
    for (const user of [queued, behind])
      expect(nativeInputs.findLast(({ inputId }) => inputId === user.id)?.outcome).toBe('completed')
    const handoff = events.findIndex(
      (event) =>
        event.type === 'native-run-complete' && event.nativeRun.inputs.some(({ inputId }) => inputId === queued.id)
    )
    expect(handoff).toBeGreaterThanOrEqual(0)
    expect(
      events
        .filter((event) => event.type === 'turn-complete')
        .map((event) => event.nativeRun?.inputs.map(({ inputId }) => inputId))
    ).toEqual([[first.id], [behind.id]])
    const lastComplete = events.findLastIndex((event) => event.type === 'turn-complete')
    expect(lastComplete).toBeGreaterThan(handoff)
    expect(events[lastComplete]).toMatchObject({
      nativeRun: { inputs: [{ inputId: behind.id, outcome: 'completed' }] }
    })
    expect(events.filter((event) => event.type === 'run-started').flatMap((event) => event.inputIds)).toEqual([
      queued.id,
      behind.id
    ])
    expect(script.calls).toHaveLength(3)
    expect(JSON.stringify(script.calls[1].messages.findLast((entry) => entry.role === 'user'))).toContain(
      'edited second'
    )
    expect(JSON.stringify(script.calls[2].messages.findLast((entry) => entry.role === 'user'))).toContain(
      'later second'
    )
    expect(messages.getSessionMessage(input.sessionId, queued.id).data.parts).toEqual(parts)
    expect(handle.durable.followups()).toEqual([])
  })

  it('reports each queued Run checkpoint before idle and replays the exact answer positions on reopen', async () => {
    const first = gate()
    const second = gate()
    script = respondingModel((call) =>
      JSON.stringify(call.messages.findLast((entry) => entry.role === 'user')).includes('second')
        ? second.wait(assistantReply('second answer'))
        : first.wait(assistantReply('first answer'))
    )
    const running = await connect()
    const original = message('first')
    await running.connection.send({ message: original })
    await first.reached
    const queued = message('second')
    await expect(submitBusy(running.connection, 'followUp', queued)).resolves.toMatchObject({ status: 'acknowledged' })
    await expect
      .poll(() => running.nativeInputs.some((state) => state.inputId === queued.id && state.facts.includes('queued')))
      .toBe(true)
    first.open()
    await second.reached
    await expect
      .poll(() => running.events.some((event) => event.type === 'run-checkpoint' && event.inputId === original.id))
      .toBe(true)
    expect(running.events.some((event) => event.type === 'turn-complete')).toBe(false)
    const checkpoint = running.events.find((event) => event.type === 'run-checkpoint' && event.inputId === original.id)!
    second.open()
    await done(running.events)
    const last = running.events.find((event) => event.type === 'run-checkpoint' && event.inputId === queued.id)!
    expect(last).toBeDefined()
    expect(last).not.toEqual(checkpoint)
    if (checkpoint.type !== 'run-checkpoint') throw new Error('Missing first Run checkpoint')
    const selected = DurableForkCheckpointSchema.parse(checkpoint.forkAnchor.checkpoint)
    const fork = await driver.fork({
      sourceSessionId: input.sessionId,
      sourceBackendId: selected.backendId,
      checkpoint: selected,
      checkpoints: [selected],
      targetSessionId: uuid(),
      targetCwd: directory,
      artifactDirectory: directory,
      signal: new AbortController().signal
    })
    const inherited = await running.connection['runtime']!.durable.commit(
      async (tx) =>
        (await tx.scanEntries({ conversationId: Number(fork.resumeToken) as ConversationId, order: 'ascending' }, 256))
          .items,
      BACKGROUND_CONTEXT
    )
    expect(JSON.stringify(inherited)).toContain('first answer')
    expect(JSON.stringify(inherited)).not.toContain('second answer')
    await running.connection.close()
    const reopened = await connect()
    await expect
      .poll(() => reopened.events.filter((event) => event.type === 'run-checkpoint'))
      .toEqual(expect.arrayContaining([checkpoint, last]))
    expect(script.calls).toHaveLength(2)
  })

  it('expands an explicit skill chip for Pi while keeping the user-only skill out of discovery', async () => {
    const { sessionId } = input
    const skills = [
      { name: 'ask-matt', userOnly: true },
      { name: 'ordinary', userOnly: false }
    ]
    snapshot.additionalSkillPaths = skills.map(({ name, userOnly }) => {
      const dir = join(directory, '.claude', 'skills', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'SKILL.md'),
        `---
name: ${name}
description: A native test skill.
disable-model-invocation: ${userOnly}
---
Instructions.
`
      )
      return dir
    })
    setScript([assistantReply('Selected skill reply'), assistantReply('Plain text reply')])
    const promptText = 'Use the ask-matt skill.'
    const prompt = `${promptText} Help with this type.`
    const descriptor = join(snapshot.additionalSkillPaths[0], 'SKILL.md')
    const selected = messages.saveMessage({
      sessionId,
      message: {
        role: 'user',
        data: {
          parts: [
            {
              type: 'text',
              text: prompt,
              providerMetadata: {
                cherry: {
                  composer: {
                    version: 1,
                    tokens: [
                      { kind: 'skill', id: 'skill:ask-matt', label: 'ask-matt', promptText, index: 0, textOffset: 0 }
                    ]
                  }
                }
              }
            }
          ]
        }
      }
    })
    const plain = message(prompt)
    const { connection, events } = await connect()
    await connection.send({ message: selected })
    await done(events, 5000)
    expect(events.filter((event) => event.type === 'error')).toEqual([])
    const first = script.calls[0]
    const selectedContent = first.messages.findLast(({ role }) => role === 'user')?.content
    expect(selectedContent).toContain(JSON.stringify(descriptor))
    expect(selectedContent).toContain('Help with this type.')
    const available = first.systemPrompt.match(/<available_skills>([\s\S]*?)<\/available_skills>/)?.[1]
    expect(available).toContain('<name>ordinary</name>')
    expect(available).not.toContain('ask-matt')

    await connection.send({ message: plain })
    await expect.poll(() => events.filter((event) => event.type === 'turn-complete').length, { timeout: 5000 }).toBe(2)
    expect(script.calls[1].messages.findLast(({ role }) => role === 'user')?.content).toBe(prompt)
    expect(messages.getSessionMessage(sessionId, selected.id).data.parts).toEqual(selected.data.parts)
    expect(messages.getSessionMessage(sessionId, plain.id).data.parts).toEqual(plain.data.parts)
  })

  it('saves a truncated Skill reply and completes its queued follow-up independently', async () => {
    const { sessionId } = input
    const skillDir = join(directory, '.agents', 'skills', 'review')
    mkdirSync(skillDir, { recursive: true })
    const path = join(skillDir, 'SKILL.md')
    writeFileSync(path, '---\nname: review\ndescription: Review changes.\n---\nReview the diff.\n')
    const held = gate()
    script = respondingModel((call) => {
      const last = JSON.stringify(call.messages.findLast((entry) => entry.role === 'user'))
      if (last.includes('follow-up question')) return assistantReply('second answer')
      return held.wait(assistantReply('first answer', 'length'))
    })
    const invocation = '/skill:review staged changes'
    const user = message(invocation)
    const assistant = messages.saveMessage({
      sessionId,
      parentId: user.id,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    const connect = driver.connect.bind(driver)
    let connection: PiDurableRuntimeConnection | undefined
    vi.spyOn(driver, 'connect').mockImplementation(async (input) => {
      connection = await connect(input)
      connections.push(connection)
      return connection
    })
    BaseService.resetInstances()
    const service = new AgentSessionRuntimeService()
    const replies = new Map<string, Promise<void>>()
    function persist(id: string, turnId: string, signal: AbortSignal, listeners: StartRuntimeTurnInput['listeners']) {
      const source = service.openTurnStream({ sessionId, turnId, signal })
      const done = pipeMessageStream(
        source,
        signal,
        { id, role: 'assistant' },
        () => {},
        () => {},
        () => {}
      ).then(async ({ finalMessage, threw }) => {
        for (const listener of listeners) {
          if (threw) {
            const error = threw.error
            await listener.onError({ status: 'error', finalMessage, error: serializeError(error) }, error)
          } else {
            await listener.onDone({ status: 'success', finalMessage })
          }
        }
      })
      replies.set(id, done)
    }
    MockApplicationUtils.setService('AiStreamManager', {
      startRuntimeTurn: ({ request, abortController, listeners }: StartRuntimeTurnInput) =>
        persist(request.messageId!, request.runtime!.turnId, abortController!.signal, listeners),
      drainRuntimeReply: async (_topicId: string, id: string) => {
        await replies.get(id)
      },
      pauseRuntimeTurn: () => {}
    })
    try {
      await service._doInit()
      sharedHosts()
      const run = service.beginTurn({
        ...input,
        agentType: 'pi-durable',
        topicId: `agent-session:${sessionId}`,
        assistantMessageId: assistant.id,
        userMessage: user
      })
      persist(assistant.id, run.turnId, run.abortController.signal, run.listeners)
      await held.reached
      const modelInput = script.calls[0].messages.findLast(({ role }) => role === 'user')?.content
      expect(modelInput).toContain(JSON.stringify(path))
      expect(modelInput).toContain('staged changes')
      expect(messages.getSessionMessage(sessionId, user.id).data.parts).toEqual([{ type: 'text', text: invocation }])

      const followUp = message('follow-up question')
      service.enqueueUserMessage(sessionId, followUp, { followUp: true })
      await expect
        .poll(() => connection?.lookupInput(connection.contextId!, followUp.id))
        .toMatchObject({
          status: 'confirmed',
          value: { found: true, input: { facts: ['accepted', 'queued'] } }
        })
      held.open()

      await expect
        .poll(() => {
          const reply = messages.replyTo(sessionId, followUp.id)
          return reply && messages.getSessionMessage(sessionId, reply.id)
        })
        .toMatchObject({
          status: 'success',
          data: { parts: expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'second answer' })]) }
        })
      await expect
        .poll(() => messages.getSessionMessage(sessionId, assistant.id))
        .toMatchObject({
          status: 'error',
          data: {
            parts: expect.arrayContaining([
              expect.objectContaining({ type: 'text', text: 'first answer' }),
              expect.objectContaining({
                type: 'data-error',
                data: expect.objectContaining({
                  i18nKey: 'output_token_limit_reached',
                  finishReason: 'length'
                })
              })
            ])
          }
        })
    } finally {
      held.open()
      await service._doDestroy()
      MockApplicationUtils.resetServices()
    }
  }, 20_000)

  it('reports both native outcomes and one reply boundary when a steer continues a truncated response', async () => {
    const held = gate()
    script = respondingModel((call) => {
      const last = JSON.stringify(call.messages.findLast((entry) => entry.role === 'user'))
      if (last.includes('correction')) return assistantReply('corrected answer')
      return held.wait(assistantReply('truncated answer', 'length'))
    })
    const { connection, events, nativeInputs } = await connect()
    const first = message('first')
    await connection.send({ message: first })
    await held.reached
    const steer = message('correction')
    await expect(submitBusy(connection, 'steer', steer)).resolves.toMatchObject({ status: 'acknowledged' })
    await expect.poll(() => nativeInputs.some((state) => state.inputId === steer.id)).toBe(true)
    held.open()
    await done(events, 10000)
    expect(events).toContainEqual(expect.objectContaining({ type: 'steer-boundary', inputIds: [steer.id] }))
    expect(events.filter((event) => event.type === 'run-started')).toEqual([])
    const boundary = events.findIndex((event) => event.type === 'turn-complete')
    expect(boundary).toBeGreaterThanOrEqual(0)
    expect(events.slice(0, boundary)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'input-state',
          input: expect.objectContaining({
            inputId: first.id,
            outcome: 'unanswered',
            error: expect.objectContaining({ code: 'output-truncated' })
          })
        }),
        expect.objectContaining({
          type: 'input-state',
          input: expect.objectContaining({ inputId: steer.id, outcome: 'completed' })
        })
      ])
    )
  })

  // AC4: a send that races running native work used to fail with "Durable already has an active submission".
  it('admits a send that arrives while native work runs', async () => {
    const held = answerByInput()
    const { connection, events, nativeInputs } = await connect()
    await connection.send({ message: message('first') })
    await held.reached
    const second = message('second')
    await connection.send({ message: second })
    held.open()
    await done(events)

    expect(text(events)).toContain('second answer')
    expect(events).toContainEqual(expect.objectContaining({ type: 'run-started', inputIds: [second.id] }))
    expect(nativeInputs.some((state) => state.inputId === second.id && state.outcome === 'completed')).toBe(true)
    expect(events.filter((event) => event.type === 'error')).toEqual([])
  })

  it('waits for a live run, steer and ordinary queued follow-up in another session', async () => {
    const held = gate()
    script = respondingModel(() => held.wait(assistantReply('first answer')))
    const paused = await connect()
    try {
      await paused.connection.send({ message: message('paused session') })
      await held.reached
      await expect(submitBusy(paused.connection, 'followUp', message('keep paused'))).resolves.toMatchObject({
        status: 'acknowledged'
      })
      await paused.connection.interrupt()
      expect(paused.handle.durable.followupsPaused()).toBe(true)

      const live = gate()
      script = respondingModel((_call, index) =>
        index === 1 ? live.wait(assistantReply('active answer')) : assistantReply('next answer')
      )
      const sessionId = uuid()
      dbh.db
        .insert(agentSessionTable)
        .values({
          id: sessionId,
          agentId: input.agentId,
          workspaceId: snapshot.session.workspace.id,
          name: 'Other chat',
          orderKey: 'a1'
        })
        .run()
      input = { ...input, sessionId }
      snapshot.session = agentSessionService.getById(sessionId)
      const running = await connect()
      try {
        const active = message('active')
        const steer = message('steer')
        const followup = message('follow-up')
        await running.connection.send({ message: active })
        await live.reached
        await expect(submitBusy(running.connection, 'steer', steer)).resolves.toMatchObject({ status: 'acknowledged' })
        await expect(submitBusy(running.connection, 'followUp', followup)).resolves.toMatchObject({
          status: 'acknowledged'
        })
        const draining = running.connection.drainChildWrites()
        expect(await drainOutcome(draining, 25)).toBe('still waiting for native writes')
        live.open()
        expect(await drainOutcome(draining)).toBe('drained')
        for (const user of [active, steer, followup])
          expect(running.nativeInputs.findLast(({ inputId }) => inputId === user.id)?.outcome).toBe('completed')
        expect(paused.handle.durable.followupsPaused()).toBe(true)
      } finally {
        live.open()
      }
    } finally {
      held.open()
    }
  })

  it('drains writes with both failed and paused queues in the same Durable owner', async () => {
    sharedHosts()
    const sessionId = input.sessionId
    const paused = await connect()
    await paused.connection.send({ message: message('fork point') })
    const answer = await savedAnswer(paused)
    const forkId = await new AgentSessionForkOperations().fork(sessionId, answer.id)

    const stop = gate()
    script = respondingModel(() => stop.wait(assistantReply('stopped answer')))
    try {
      await paused.connection.send({ message: message('stop this turn') })
      await stop.reached
      await expect(submitBusy(paused.connection, 'followUp', message('keep paused'))).resolves.toMatchObject({
        status: 'acknowledged'
      })
      await paused.connection.interrupt()
    } finally {
      stop.open()
    }
    const pausedInbox = await nativeInbox(paused.connection)
    expect(pausedInbox).toMatchObject({ followUpsPaused: true, items: [{ mode: 'followUp' }] })

    input = { ...input, sessionId: forkId }
    const running = await connect()
    const runtime = running.connection['runtime']!
    expect(runtime).toBe(paused.connection['runtime'])
    expect(running.handle.thread.id).not.toBe(paused.handle.thread.id)

    const failure = gate()
    script = respondingModel(() =>
      failure.wait({ ...assistantReply('', 'error'), errorMessage: '402 Insufficient Balance' })
    )
    const queued = message('ordinary follow-up')
    try {
      await running.connection.send({ message: message('fail before placing the follow-up') })
      await failure.reached
      await expect(submitBusy(running.connection, 'followUp', queued)).resolves.toMatchObject({
        status: 'acknowledged'
      })
    } finally {
      failure.open()
    }
    await done(running.events)
    const ordinaryInbox = await nativeInbox(running.connection)
    expect(ordinaryInbox.followUpsPaused).toBeUndefined()
    expect(ordinaryInbox.followUpsDeferred).toBeUndefined()
    expect(ordinaryInbox.items).toMatchObject([{ mode: 'followUp' }])
    await expect
      .poll(() => (runtime.durable as Harness).inspect(BACKGROUND_CONTEXT))
      .toMatchObject({
        tasks: [],
        submissions: expect.arrayContaining([
          expect.objectContaining({
            id: ordinaryInbox.items[0].id,
            conversationId: Number(running.handle.thread.id),
            status: 'queued'
          })
        ])
      })

    expect(await drainOutcome(running.connection.drainChildWrites())).toBe('drained')
    expect(await nativeInbox(running.connection)).toEqual(ordinaryInbox)
    setScript([assistantReply('queued answer')])
    await running.connection.send({ message: message('continue the fork') })
    await running.connection.drainChildWrites()
    expect(running.nativeInputs.findLast(({ inputId }) => inputId === queued.id)?.outcome).toBe('completed')
    expect(await nativeInbox(paused.connection)).toEqual(pausedInbox)
  }, 20_000)

  it('keeps a queued submission editable after Stop and runs the saved edit on Resume', async () => {
    const held = answerByInput()
    const { connection, events, nativeInputs, handle } = await connect()
    await connection.send({ message: message('first') })
    await held.reached
    const second = messages.saveMessage({
      sessionId: input.sessionId,
      stageFollowup: true,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'second' }] } }
    })
    await submitBusy(connection, 'followUp', second)
    await expect.poll(handle.durable.followups).toMatchObject([{ inputId: second.id }])
    const token = uuid()
    const editor = { id: 'editor', isLive: (id: string) => id === 'editor' }
    await expect(
      connection.changeFollowups({ type: 'begin-edit', inputId: second.id, revision: 0, token }, undefined, editor)
    ).resolves.toBe(true)
    const waiting = handle.durable.followups()

    await connection.interrupt()
    expect(handle.durable.followupsPaused()).toBe(true)
    await expect.poll(() => events.some((event) => event.type === 'stop-confirmed')).toBe(true)
    const inbox = await nativeInbox(connection)
    expect(inbox).toMatchObject({
      followUpsPaused: true,
      items: [{ id: waiting[0].submissionId, mode: 'followUp', editHold: { token, owner: editor.id } }]
    })
    expect(await drainOutcome(connection.drainChildWrites())).toBe('drained')
    expect(await nativeInbox(connection)).toEqual(inbox)
    expect(handle.durable.followups()).toEqual(waiting)
    expect(script.calls).toHaveLength(1)
    expect(nativeInputs.findLast((state) => state.inputId === second.id)?.outcome).toBeUndefined()
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'run-started', inputIds: [second.id] }))

    const parts = [{ type: 'text' as const, text: 'edited second' }]
    await expect(
      connection.changeFollowups({ type: 'edit', inputId: second.id, revision: 0, token, parts }, undefined, editor)
    ).resolves.toBe(true)
    expect(handle.durable.followupsPaused()).toBe(true)
    expect(messages.getSessionMessage(input.sessionId, second.id).data.parts).toEqual(parts)

    await expect(connection.changeFollowups({ type: 'resume' })).resolves.toBe(true)
    await expect.poll(() => nativeInputs.findLast((state) => state.inputId === second.id)?.outcome).toBe('completed')
    expect(JSON.stringify(script.calls.at(-1)?.messages.findLast((entry) => entry.role === 'user'))).toContain(
      'edited second'
    )
    expect(text(events)).toContain('second answer')
    expect(events.filter((event) => event.type === 'run-started').flatMap((event) => event.inputIds)).toEqual([
      second.id
    ])
    await connection.drainChildWrites()
    expect(script.calls).toHaveLength(2)
    expect(handle.durable.followups()).toEqual([])
  })

  it.each(['legacy', 'interrupted', 'removed', 'removed-and-discarded'])(
    'recovers a %s follow-up before acknowledgement',
    async (kind) => {
      const removed = kind.startsWith('removed')
      const discarded = kind === 'removed-and-discarded'
      const held = answerByInput()
      const { connection, handle } = await connect()
      const active = message('first')
      await connection.send({ message: active })
      await held.reached
      const queued = messages.saveMessage({
        sessionId: input.sessionId,
        ...(kind !== 'legacy' && { stageFollowup: true }),
        message: { role: 'user', data: { parts: [{ type: 'text', text: 'second' }] } }
      })
      await expect(submitBusy(connection, 'followUp', queued)).resolves.toMatchObject({ status: 'acknowledged' })
      await expect.poll(() => handle.durable.followups().map(({ inputId }) => inputId)).toEqual([queued.id])
      const [{ submissionId }] = handle.durable.followups()
      const context = contexts.context(connection.contextId!)
      const threadId = Number(context.nativeThreadId) as ConversationId
      if (removed)
        await expect(handle.durable.changeFollowups({ type: 'withdraw', inputId: queued.id })).resolves.toBe(true)
      if (discarded) messages.discardStagedFollowup(input.sessionId, queued.id, context.id)
      await connection.close()

      // Settle the held turn so recovery can inspect a store without active work.
      const backend = contexts.durableStore(context.durableStoreId!)
      const harness = await Harness.open(
        await openDurableStorage(backend),
        {
          models: createModels(),
          registry: createRegistry()
        },
        BACKGROUND_CONTEXT
      )
      try {
        if (!removed) expect(await harness.abortSubmission(submissionId, BACKGROUND_CONTEXT, threadId)).toBe('aborted')
        await (await harness.conversation(threadId, BACKGROUND_CONTEXT))!.abort(BACKGROUND_CONTEXT)
        expect(await harness.commit((tx) => tx.submission(submissionId), BACKGROUND_CONTEXT)).toMatchObject({
          status: 'unanswered',
          reason: removed ? 'withdrawn' : 'aborted'
        })
      } finally {
        await harness.close(BACKGROUND_CONTEXT)
      }
      if (!discarded) expect(messages.getSessionMessage(input.sessionId, queued.id).status).toBe('success')
      expect(contexts.durableStore(backend.id).needsRecoveryCheck).toBe(true)

      const reopened = new PiDurableRuntimeDriver()
      await reopened.recoverWork()
      if (removed) {
        expect(() => messages.getSessionMessage(input.sessionId, queued.id)).toThrow()
        expect(messages.getSessionMessage(input.sessionId, active.id).status).toBe('success')
        expect(contexts.durableStore(backend.id).needsRecoveryCheck).toBe(false)
        return
      }
      const restored = messages.getSessionMessage(input.sessionId, queued.id)
      expect(restored).toMatchObject({ status: 'paused', data: { parts: [{ type: 'text', text: 'second' }] } })
      expect(messages.replyTo(input.sessionId, queued.id)).toBeUndefined()
      expect(messages.getSessionMessage(input.sessionId, active.id).status).toBe('success')
      contexts.markDurableStoreRecoveryCheck(backend.id, true)
      await reopened.recoverWork()
      expect(messages.getSessionMessage(input.sessionId, queued.id).updatedAt).toBe(restored.updatedAt)
    }
  )

  it('keeps a durable follow-up on its native thread when the receipt is lost after acceptance', async () => {
    const held = answerByInput()
    const { connection, events } = await connect()
    await connection.send({ message: message('first') })
    await held.reached
    const durable = connection['handle']!.durable
    const submit = durable.submitStagedFollowup
    vi.spyOn(durable, 'submitStagedFollowup').mockImplementationOnce(async (draft) => {
      await submit(draft)
      throw new Error('lost receipt')
    })
    const second = messages.saveMessage({
      sessionId: input.sessionId,
      stageFollowup: true,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'second' }] } }
    })
    try {
      await expect(submitBusy(connection, 'followUp', second)).resolves.toMatchObject({
        inputId: second.id,
        status: 'unknown'
      })
    } finally {
      held.open()
    }
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ type: 'run-started', inputIds: [second.id] }))
  })

  it('recovers inputs saved before native admission when opening the owning session', async () => {
    const { connection } = await connect()
    const sessionId = input.sessionId
    const saved = ['without a binding', 'with a binding'].map((text) =>
      messages.saveMessage({
        sessionId,
        stageFollowup: true,
        message: { role: 'user', data: { parts: [{ type: 'text', text }] } }
      })
    )
    bindNativeInput(sessionId, connection.contextId!, saved[1])
    await connection.close()
    await driver.recoverWork()
    expect(messages.listSessionMessages(sessionId).items).toEqual([])
    await connect()
    expect(messages.listSessionMessages(sessionId).items).toEqual(
      expect.arrayContaining(saved.map(({ id }) => expect.objectContaining({ id, status: 'paused', replyId: null })))
    )
  })

  it('rejects stale follow-up content before binding or dispatch', async () => {
    const held = answerByInput()
    const { connection, events } = await connect()
    await connection.send({ message: message('first') })
    await held.reached
    const second = message('second')
    const changed = { ...second, data: { parts: [{ type: 'text' as const, text: 'edited elsewhere' }] } }

    expect(() => submitBusy(connection, 'followUp', changed)).toThrow('Native input content changed')
    expect(messages.inputBinding(input.sessionId, second.id)).toBeUndefined()
    held.open()
    await done(events)
  })

  // AC4: the queued input is Durable's record, so it is answered after the app exits mid-turn.
  it('answers a queued follow-up after reopening', async () => {
    const held = answerByInput()
    const first = await connect()
    const user = message('first')
    await first.connection.send({ message: user })
    await held.reached
    const second = message('second')
    await submitBusy(first.connection, 'followUp', second)
    await expect
      .poll(() => first.nativeInputs.some((state) => state.nativeInput && state.facts.includes('queued')))
      .toBe(true)
    await first.connection.close()

    script = respondingModel((call) =>
      assistantReply(
        JSON.stringify(call.messages.findLast((entry) => entry.role === 'user')).includes('second')
          ? 'second answer'
          : 'first answer'
      )
    )
    const reopened = await connect()
    await done(reopened.events)
    expect(reopened.events).toContainEqual(
      expect.objectContaining({ type: 'autonomous-turn-state', state: 'started', recoveredInputId: user.id })
    )
    expect(reopened.events).toContainEqual(expect.objectContaining({ type: 'run-started', inputIds: [second.id] }))
    expect(text(reopened.events)).toContain('second answer')
    expect(reopened.nativeInputs.some((state) => state.inputId === second.id && state.outcome === 'completed')).toBe(
      true
    )
  })

  it('confirms a placed input on reopen when Main stopped before recording the acknowledgement', async () => {
    holdResponse('initial placement')
    const first = await connect()
    const context = contexts.context(first.connection.contextId!)
    const user = message('work after crash')
    const draft = prepareNativeSubmission(input.sessionId, user.id, context.id)
    const result = await first.handle.durable.submitTurn(draft)
    expect(result).toMatchObject({ status: 'acknowledged', facts: expect.arrayContaining(['placed']) })
    await expect.poll(() => text(first.events)).toContain('initial placement')
    await first.connection.close()
    expect(contexts.context(context.id).status).toBe('pending')

    setScript([assistantReply('resumed answer')])
    const reopened = await connect()
    await done(reopened.events)
    expect(contexts.context(context.id)).toMatchObject({
      status: 'active',
      nativeThreadId: context.nativeThreadId,
      durableStoreId: context.durableStoreId
    })
    expect(reopened.connection.contextId).toBe(context.id)
    expect(text(reopened.events)).toContain('resumed answer')
  })

  // Catches a resumed input surfacing as unattributed background work, which detaches it from its reply.
  it('names the placed input that reopening resumes', async () => {
    holdResponse('interrupted by exit')
    const first = await connect()
    const user = message('work')
    await first.connection.send({ message: user })
    await expect.poll(() => text(first.events)).toBe('interrupted by exit')
    await first.connection.close()

    setScript([assistantReply('resumed answer')])
    const reopened = await connect()
    await done(reopened.events)
    expect(reopened.events).toContainEqual(
      expect.objectContaining({ type: 'autonomous-turn-state', state: 'started', recoveredInputId: user.id })
    )
    expect(text(reopened.events)).toContain('resumed answer')
    expect(reopened.nativeInputs.some((state) => state.inputId === user.id && state.outcome === 'completed')).toBe(true)
  })

  it.each([true, false])('waits for native-only pending work with a retained message: %s', async (retained) => {
    const { connection, events, handle } = await connect()
    const context = prepareDurableBranch(input.sessionId)
    const nativeInput = { session: handle.thread, id: runtimeId<'native-input'>('queued-input') }
    const user = retained ? message('queued before restart') : undefined
    if (user) prepareNativeSubmission(input.sessionId, user.id, context.id)
    const queued: InputState = {
      ...(user && { inputId: runtimeId<'input'>(user.id) }),
      nativeInput,
      facts: ['accepted', 'queued']
    }
    const observer = connection as unknown as {
      onObservation(batch: DurableObservation): void
    }
    const snapshot = { type: 'snapshot' as const, messages: [], inputs: [queued] }
    observer.onObservation({
      backgroundResults: { status: 'confirmed', value: { active: false, pending: [], notification: [] } },
      events: [{ ...snapshot, activity: { state: 'active' } }],
      aliases: {},
      live: []
    })
    observer.onObservation({
      backgroundResults: { status: 'confirmed', value: { active: false, pending: [], notification: [] } },
      events: [{ ...snapshot, activity: { state: 'idle' } }],
      aliases: {},
      live: []
    })
    await expect
      .poll(() => events.some((event) => event.type === 'autonomous-turn-state' && event.state === 'started'))
      .toBe(true)
    expect(events.filter((event) => event.type === 'turn-complete' || event.type === 'error')).toEqual([])
    const completed = { ...queued, outcome: 'completed' as const }
    observer.onObservation({
      backgroundResults: { status: 'confirmed', value: { active: false, pending: [], notification: [] } },
      events: [{ ...snapshot, inputs: [completed], activity: { state: 'idle' } }],
      aliases: {},
      live: [],
      completion: { inputs: [completed] }
    })
    await done(events)
    expect(events.filter((event) => event.type === 'turn-complete')).toHaveLength(1)
    expect(events.filter((event) => event.type === 'error')).toEqual([])
    expect(script.calls).toHaveLength(0)
  })

  it.each(['rejected', 'unsupported', 'unknown'] as const)(
    'preserves only uncertain input bindings after %s',
    async (status) => {
      const { connection, handle } = await connect()
      const user = message('not accepted')
      vi.spyOn(handle.durable, 'submitTurn').mockResolvedValue({
        status,
        inputId: runtimeId(user.id),
        error: { operation: 'submit', code: 'fixture', message: status }
      })
      await expect(connection.send({ message: user })).rejects.toThrow(status)
      if (status === 'unknown') {
        expect(messages.inputBinding(input.sessionId, user.id)?.contextId).toBe(
          prepareDurableBranch(input.sessionId).id
        )
        expect(() => messages.deleteSessionMessage(input.sessionId, user.id)).toThrow('native input binding')
      } else {
        expect(messages.inputBinding(input.sessionId, user.id)).toBeUndefined()
        messages.updateSessionMessage(input.sessionId, user.id, {
          data: { parts: [{ type: 'text', text: 'corrected' }] }
        })
        messages.deleteSessionMessage(input.sessionId, user.id)
        expect(() => messages.getSessionMessage(input.sessionId, user.id)).toThrow()
      }
      expect(script.calls).toHaveLength(0)
    }
  )

  // Catches a finished child kept loaded because its run end arrives as an activity change, not a snapshot.
  it('releases a background child after its run ends and keeps its final answer', async () => {
    let root = ''
    script = respondingModel((call) => {
      root ||= call.sessionId!
      if (call.sessionId !== root) return assistantReply('child final answer')
      if (!call.messages.some((entry) => entry.role === 'toolResult'))
        return assistantReply(
          [toolCallPart('spawn', 'subagent', { description: 'research', prompt: 'child work', background: true })],
          'toolUse'
        )
      return assistantReply('parent done')
    })
    const { connection, events } = await connect()
    await connection.send({ message: message('delegate') })
    await done(events, CHILD_WAIT.timeout)
    await expect.poll(() => connection['releasedChildren'].size, CHILD_WAIT).toBe(1)
    expect(await connection['childResources']()).toEqual([])
    const [released] = connection['releasedChildren'].values()
    expect(JSON.stringify(savedChildView(contexts.context(released.contextId!)).messages)).toContain(
      'child final answer'
    )
  })

  // Catches each run start reporting and rebinding every earlier input again.
  it('reports each input state once across runs', async () => {
    setScript([assistantReply('first answer'), assistantReply('second answer')])
    const { connection, events } = await connect()
    for (const [index, text] of ['first', 'second'].entries()) {
      await connection.send({ message: message(text) })
      await expect.poll(() => events.filter((event) => event.type === 'turn-complete').length).toBe(index + 1)
    }
    const states = events.flatMap((event) => (event.type === 'input-state' ? [JSON.stringify(event.input)] : []))
    expect(states.length).toBeGreaterThan(0)
    expect(states).toEqual([...new Set(states)])
  })

  // Catches a root that still steers into a run that has already ended.
  it('stops accepting steers once its run ends', async () => {
    setScript([assistantReply('answer')])
    const { connection, events } = await connect()
    await connection.send({ message: message('question') })
    await done(events)
    const late = message('too late')
    await expect(
      connection.threadInput!.steer!.submit({ inputId: runtimeId(late.id), message: late })
    ).resolves.toMatchObject({ status: 'rejected' })
  })
  // Catches a child retry appearing on the root or another child, including before native content exists.
  it('routes model retry status to the root and its independent children', async () => {
    let retry: ((event: RetryPartData, sessionId: string) => void) | undefined
    mocks.binding.mockImplementation(async (_input, _provider, _model, _usage, _shared, onRetry) => {
      retry = onRetry
      return createTestBinding({ model: MODEL, stream: script.model })
    })
    const held = gate()
    const childSessions = new Map<string, string>()
    let root = ''
    script = respondingModel(async (call) => {
      root ||= call.sessionId!
      if (call.sessionId !== root) {
        const modelId = `child-${childSessions.size + 1}`
        childSessions.set(call.sessionId!, modelId)
        retry?.({ state: 'retrying', modelId, attempt: 2, reason: 'http 429' }, call.sessionId!)
        await held.wait(undefined)
        retry?.({ state: 'settled' }, call.sessionId!)
        return assistantReply(`${modelId} recovered`)
      }
      if (!call.messages.some((entry) => entry.role === 'toolResult')) {
        retry?.({ state: 'retrying', modelId: 'root-model', attempt: 2, reason: 'http 429' }, root)
        retry?.({ state: 'settled' }, root)
        return assistantReply(
          [
            subagentCall('retry-A', { description: 'retry-A', prompt: 'work-A', background: true, fork: false }),
            subagentCall('retry-B', { description: 'retry-B', prompt: 'work-B', background: true, fork: false })
          ],
          'toolUse'
        )
      }
      return assistantReply('parent done')
    })
    const { connection, events } = await connect()
    try {
      await connection.send({ message: message('delegate retry work') })
      await expect.poll(() => childSessions.size, { timeout: 10000 }).toBe(2)
      const first = childTimeline(input.sessionId, 'retry-A')
      const second = childTimeline(input.sessionId, 'retry-B')
      expect(first).toBeDefined()
      expect(second).toBeDefined()
      const detachFirst = first!.subscribe(() => {})
      const detachSecond = second!.subscribe(() => {})
      try {
        const statuses = (view: NonNullable<typeof first>) =>
          view
            .snapshot()
            .messages.flatMap((m) => m.parts)
            .flatMap((part) => (part.type === 'data-retry' ? [part.data] : []))
        await expect.poll(() => statuses(first!), { timeout: 10000 }).toHaveLength(1)
        await expect.poll(() => statuses(second!), { timeout: 10000 }).toHaveLength(1)
        expect(statuses(first!)[0]).not.toEqual(statuses(second!)[0])
        expect(events.flatMap((event) => (event.type === 'data-retry' ? [event.data] : []))).toEqual([
          { state: 'retrying', modelId: 'root-model', attempt: 2, reason: 'http 429' },
          { state: 'settled' }
        ])
        held.open()
        await expect.poll(() => statuses(first!), { timeout: 10000 }).toEqual([])
        await expect.poll(() => statuses(second!), { timeout: 10000 }).toEqual([])
        await connection.drainChildWrites()
        for (const view of [first!, second!]) {
          const saved = savedChildView(contexts.context(view.snapshot().contextId))
          expect(JSON.stringify(saved.messages)).toContain('recovered')
          expect(JSON.stringify(saved.messages)).not.toContain('data-retry')
        }
      } finally {
        detachFirst()
        detachSecond()
      }
    } finally {
      held.open()
    }
  })

  describe('/clear slash command', () => {
    function setupServiceTurnHarness() {
      BaseService.resetInstances()
      const service = new AgentSessionRuntimeService()
      const replies = new Map<string, Promise<void>>()
      function persist(id: string, turnId: string, signal: AbortSignal, listeners: StartRuntimeTurnInput['listeners']) {
        const source = service.openTurnStream({ sessionId: input.sessionId, turnId, signal })
        const finished = pipeMessageStream(
          source,
          signal,
          { id, role: 'assistant' },
          () => {},
          () => {},
          () => {}
        ).then(async ({ finalMessage, threw }) => {
          for (const listener of listeners) {
            if (threw) {
              const error = threw.error
              await listener.onError({ status: 'error', finalMessage, error: serializeError(error) }, error)
            } else {
              await listener.onDone({ status: 'success', finalMessage })
            }
          }
        })
        replies.set(id, finished)
      }
      MockApplicationUtils.setService('AiStreamManager', {
        startRuntimeTurn: ({ request, abortController, listeners }: StartRuntimeTurnInput) =>
          persist(request.messageId!, request.runtime!.turnId, abortController!.signal, listeners),
        drainRuntimeReply: async (_topicId: string, id: string) => {
          await replies.get(id)
        },
        pauseRuntimeTurn: () => {}
      })
      const sendTurn = async (promptText: string) => {
        const user = message(promptText)
        const assistant = messages.saveMessage({
          sessionId: input.sessionId,
          parentId: user.id,
          message: { role: 'assistant', status: 'pending', data: { parts: [] } }
        })
        const run = service.beginTurn({
          ...input,
          agentType: 'pi-durable',
          topicId: `agent-session:${input.sessionId}`,
          assistantMessageId: assistant.id,
          userMessage: user
        })
        persist(assistant.id, run.turnId, run.abortController.signal, run.listeners)
        await replies.get(assistant.id)
        return { user, assistant }
      }
      return { service, sendTurn, persist, replies }
    }

    it('creates a data-clear boundary, clears caches, starts the next turn in a fresh context, and preserves pre-clear history', async () => {
      setScript([assistantReply('Remembered alpha'), assistantReply('Clean beta')])
      const { service, sendTurn } = setupServiceTurnHarness()
      const cache = application.get('CacheService')
      try {
        await service._doInit()
        registerRuntimeDrivers()
        sharedHosts()

        await sendTurn('Secret pre-clear alpha')
        const firstContext = contexts.resolveBranchContext(
          input.sessionId,
          messages.captureHead(input.sessionId),
          'pi-durable'
        ).branchContext?.row!
        expect(firstContext).toBeDefined()
        expect(firstContext.status).toBe('active')

        cache.setShared(AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(input.sessionId), {
          modelId,
          result: { status: 'confirmed', value: { model: 'test-model', revision: 'r1', basis: 'current-context' } }
        })
        cache.setShared(AGENT_SESSION_GOAL_CACHE_KEY(input.sessionId), {
          contextId: firstContext.id,
          status: { id: 'g1', objective: 'Old goal', phase: 'active', canResume: false }
        })

        const clearResult = await service.runSlashCommand(input.sessionId, '/clear')
        expect(clearResult).toMatchObject({
          accepted: true,
          commandName: 'clear',
          notice: { severity: 'info' }
        })

        const headAfterClear = messages.captureHead(input.sessionId)
        const boundary = messages.getSessionMessage(input.sessionId, headAfterClear)
        expect(boundary).toMatchObject({
          role: 'system',
          data: { parts: [{ type: 'data-clear', data: {} }] }
        })
        expect(
          dbh.db
            .select()
            .from(agentSessionMessageTable)
            .where(eq(agentSessionMessageTable.sessionId, input.sessionId))
            .all()
            .some((row) => JSON.stringify(row.data).includes('/clear'))
        ).toBe(false)
        await expect.poll(() => cache.getShared(AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(input.sessionId))).toBeUndefined()
        await expect.poll(() => cache.getShared(AGENT_SESSION_GOAL_CACHE_KEY(input.sessionId))).toBeUndefined()

        const clearedContext = contexts.resolveBranchContext(input.sessionId, headAfterClear, 'pi-durable')
          .branchContext?.row!
        expect(clearedContext.id).not.toBe(firstContext.id)
        expect(clearedContext.durableStoreId).toBe(firstContext.durableStoreId)
        expect(clearedContext.nativeThreadId).not.toBe(firstContext.nativeThreadId)
        expect(clearedContext.status).toBe('active')
        expect(clearedContext.handoffCutoffMessageId).toBe(headAfterClear)
        expect(clearedContext.handoffStatus).toBe('delivered')
        expect(contexts.context(firstContext.id)).toMatchObject({
          status: 'active',
          nativeThreadId: firstContext.nativeThreadId
        })

        await sendTurn('Fresh post-clear beta')
        const secondHead = messages.captureHead(input.sessionId)
        const secondContext = contexts.resolveBranchContext(input.sessionId, secondHead, 'pi-durable').branchContext
          ?.row!
        expect(secondContext.id).toBe(clearedContext.id)
        expect(contexts.context(firstContext.id).status).toBe('active')

        expect(script.calls).toHaveLength(2)
        expect(JSON.stringify(script.calls[1].messages)).toContain('Fresh post-clear beta')
        expect(JSON.stringify(script.calls[1].messages)).not.toContain('Secret pre-clear alpha')
        expect(JSON.stringify(script.calls[1].messages)).not.toContain('Remembered alpha')

        await service.closeSession(input.sessionId)
        expect(
          contexts.resolveBranchContext(input.sessionId, messages.captureHead(input.sessionId), 'pi-durable')
            .branchContext?.row.id
        ).toBe(clearedContext.id)
      } finally {
        if (service.isReady) await service._doDestroy()
        MockApplicationUtils.resetServices()
      }
    })

    it('handles consecutive /clear calls in the same durable store and binds the latest context across reopen', async () => {
      setScript([assistantReply('Before clear'), assistantReply('After double clear')])
      const { service, sendTurn } = setupServiceTurnHarness()
      try {
        await service._doInit()
        registerRuntimeDrivers()
        sharedHosts()

        await sendTurn('First message')
        const storesBefore = dbh.db.select().from(agentDurableStoreTable).all().length

        await expect(service.runSlashCommand(input.sessionId, '/clear')).resolves.toMatchObject({ accepted: true })
        const firstBoundary = messages.captureHead(input.sessionId)
        const afterFirst = contexts.resolveBranchContext(input.sessionId, firstBoundary, 'pi-durable').branchContext
          ?.row!
        expect(afterFirst).toMatchObject({
          status: 'active',
          handoffCutoffMessageId: firstBoundary,
          handoffStatus: 'delivered'
        })

        await expect(service.runSlashCommand(input.sessionId, '/clear')).resolves.toMatchObject({ accepted: true })
        const secondBoundary = messages.captureHead(input.sessionId)
        expect(secondBoundary).not.toBe(firstBoundary)
        expect(
          dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, secondBoundary)).get()
        ).toMatchObject({
          role: 'system',
          parentId: firstBoundary
        })
        expect(messages.getSessionMessage(input.sessionId, secondBoundary)).toMatchObject({
          role: 'system',
          data: { parts: [{ type: 'data-clear', data: {} }] }
        })
        const afterSecond = contexts.resolveBranchContext(input.sessionId, secondBoundary, 'pi-durable').branchContext
          ?.row!
        expect(afterSecond.id).not.toBe(afterFirst.id)
        expect(afterSecond.nativeThreadId).not.toBe(afterFirst.nativeThreadId)
        expect(afterSecond).toMatchObject({
          durableStoreId: afterFirst.durableStoreId,
          status: 'active',
          handoffCutoffMessageId: secondBoundary,
          handoffStatus: 'delivered'
        })
        expect(dbh.db.select().from(agentDurableStoreTable).all()).toHaveLength(storesBefore)

        const allContexts = dbh.db
          .select()
          .from(agentSessionContextTable)
          .where(eq(agentSessionContextTable.sessionId, input.sessionId))
          .all()
        expect(new Set(allContexts.map((row) => row.durableStoreId)).size).toBe(1)

        await service.closeSession(input.sessionId)
        expect(contexts.resolveBranchContext(input.sessionId, secondBoundary, 'pi-durable').branchContext?.row.id).toBe(
          afterSecond.id
        )

        await sendTurn('Second message')
        expect(script.calls).toHaveLength(2)
        expect(JSON.stringify(script.calls[1].messages)).not.toContain('First message')
      } finally {
        if (service.isReady) await service._doDestroy()
        MockApplicationUtils.resetServices()
      }
    })

    it('clears an active /goal on /clear so the goal does not resurrect after reopen', async () => {
      const { service } = setupServiceTurnHarness()
      const cache = application.get('CacheService')
      try {
        await service._doInit()
        registerRuntimeDrivers()
        sharedHosts()

        await expect(service.runSlashCommand(input.sessionId, '/goal Track empty session goal')).resolves.toMatchObject(
          {
            accepted: true
          }
        )
        await expect
          .poll(() => cache.getShared(AGENT_SESSION_GOAL_CACHE_KEY(input.sessionId)))
          .toMatchObject({ status: { objective: 'Track empty session goal' } })
        await expect
          .poll(() => cache.getShared(AGENT_SESSION_GOAL_CACHE_KEY(input.sessionId)))
          .toMatchObject({ status: { lastStop: { code: 'no_progress' } } })
        await expect.poll(() => service.getSessionBusyState(input.sessionId, { scope: 'idle' }).busy).toBe(false)

        await expect(service.runSlashCommand(input.sessionId, '/clear')).resolves.toMatchObject({ accepted: true })
        await expect.poll(() => cache.getShared(AGENT_SESSION_GOAL_CACHE_KEY(input.sessionId)) ?? null).toBeNull()

        const goalStatus = await service.runSlashCommand(input.sessionId, '/goal')
        expect(goalStatus).toMatchObject({
          accepted: true,
          notice: { title: 'No goal is set. Use /goal <objective> to create one.' }
        })

        const clearedContext = contexts.resolveBranchContext(
          input.sessionId,
          messages.captureHead(input.sessionId),
          'pi-durable'
        ).branchContext?.row!
        await service.closeSession(input.sessionId)
        await service.refreshSessionGoal(input.sessionId)
        expect(cache.getShared(AGENT_SESSION_GOAL_CACHE_KEY(input.sessionId)) ?? null).toBeNull()
        await expect(driver.readGoalStatus(clearedContext)).resolves.toBeNull()
      } finally {
        if (service.isReady) await service._doDestroy()
        MockApplicationUtils.resetServices()
      }
    })

    it('rejects /clear while a turn is active and rejects /clear from mid-turn threadInput', async () => {
      const held = gate()
      script = respondingModel(() => held.wait(assistantReply('Finished active turn')))
      const { service, persist, replies } = setupServiceTurnHarness()
      let liveConnection: PiDurableRuntimeConnection | undefined
      const originalConnect = PiDurableRuntimeDriver.prototype.connect
      const connectSpy = vi
        .spyOn(PiDurableRuntimeDriver.prototype, 'connect')
        .mockImplementation(async function (this: PiDurableRuntimeDriver, arg) {
          const connection = await originalConnect.call(this, arg)
          liveConnection = connection
          return connection
        })
      try {
        await service._doInit()
        registerRuntimeDrivers()
        sharedHosts()

        const user = message('Long running prompt')
        const assistant = messages.saveMessage({
          sessionId: input.sessionId,
          parentId: user.id,
          message: { role: 'assistant', status: 'pending', data: { parts: [] } }
        })
        const run = service.beginTurn({
          ...input,
          agentType: 'pi-durable',
          topicId: `agent-session:${input.sessionId}`,
          assistantMessageId: assistant.id,
          userMessage: user
        })
        persist(assistant.id, run.turnId, run.abortController.signal, run.listeners)
        await held.reached

        const clearResult = await service.runSlashCommand(input.sessionId, '/clear')
        expect(clearResult).toMatchObject({
          accepted: false,
          notice: { severity: 'error' }
        })
        expect(messages.captureHead(input.sessionId)).toBe(assistant.id)

        const midClearSteer = messages.saveMessage({
          sessionId: input.sessionId,
          stageFollowup: true,
          message: { role: 'user', data: { parts: [{ type: 'text', text: '/clear' }] } }
        })
        await expect(submitBusy(liveConnection!, 'steer', midClearSteer)).resolves.toMatchObject({
          status: 'rejected',
          error: { code: 'unavailable' }
        })
        const midClearFollowUp = messages.saveMessage({
          sessionId: input.sessionId,
          stageFollowup: true,
          message: { role: 'user', data: { parts: [{ type: 'text', text: '/clear' }] } }
        })
        await expect(submitBusy(liveConnection!, 'followUp', midClearFollowUp)).resolves.toMatchObject({
          status: 'rejected',
          error: { code: 'unavailable' }
        })

        held.open()
        await replies.get(assistant.id)
        expect(messages.getSessionMessage(input.sessionId, assistant.id)).toMatchObject({
          status: 'success',
          data: {
            parts: expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'Finished active turn' })])
          }
        })
      } finally {
        connectSpy.mockRestore()
        held.open()
        if (service.isReady) await service._doDestroy()
        MockApplicationUtils.resetServices()
      }
    })

    it('withdraws paused durable follow-ups on /clear and starts the next turn clean', async () => {
      const held = gate()
      script = respondingModel((call) => {
        const last = JSON.stringify(call.messages.findLast((entry) => entry.role === 'user'))
        if (last.includes('After clear prompt')) return assistantReply('Clean after paused clear')
        return held.wait(assistantReply('Stopped mid-turn'))
      })
      const { service, persist, replies, sendTurn } = setupServiceTurnHarness()
      const cache = application.get('CacheService')
      const topicId = `agent-session:${input.sessionId}`
      try {
        await service._doInit()
        registerRuntimeDrivers()
        sharedHosts()

        const user = message('Initial prompt')
        const assistant = messages.saveMessage({
          sessionId: input.sessionId,
          parentId: user.id,
          message: { role: 'assistant', status: 'pending', data: { parts: [] } }
        })
        const run = service.beginTurn({
          ...input,
          agentType: 'pi-durable',
          topicId,
          assistantMessageId: assistant.id,
          userMessage: user
        })
        persist(assistant.id, run.turnId, run.abortController.signal, run.listeners)
        await held.reached

        const queued = message('Paused followup prompt')
        service.enqueueUserMessage(input.sessionId, queued, { followUp: true })
        await expect
          .poll(() => cache.getShared(AGENT_SESSION_FOLLOWUPS_CACHE_KEY(topicId))?.items.map(({ id }) => id))
          .toEqual([queued.id])

        await Promise.all([service.stopSession(input.sessionId, 'user-requested'), replies.get(assistant.id)])
        await expect
          .poll(() => cache.getShared(AGENT_SESSION_FOLLOWUPS_CACHE_KEY(topicId)))
          .toMatchObject({ paused: true, items: [{ id: queued.id }] })

        const clearResult = await service.runSlashCommand(input.sessionId, '/clear')
        expect(clearResult).toMatchObject({ accepted: true, notice: { severity: 'info' } })
        await expect
          .poll(() => cache.getShared(AGENT_SESSION_FOLLOWUPS_CACHE_KEY(topicId)))
          .toEqual({ items: [], paused: false })

        await sendTurn('After clear prompt')
        const lastCall = script.calls.at(-1)!
        expect(JSON.stringify(lastCall.messages)).toContain('After clear prompt')
        expect(JSON.stringify(lastCall.messages)).not.toContain('Paused followup prompt')
        expect(JSON.stringify(lastCall.messages)).not.toContain('Initial prompt')
      } finally {
        held.open()
        if (service.isReady) await service._doDestroy()
        MockApplicationUtils.resetServices()
      }
    }, 20_000)
  })
})
