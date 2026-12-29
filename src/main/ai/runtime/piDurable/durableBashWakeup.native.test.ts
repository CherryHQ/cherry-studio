import { existsSync, mkdirSync } from 'node:fs'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import {
  assistantReply,
  createTestBinding,
  MODEL,
  respondingModel,
  tempDir,
  toolCallPart
} from '@test-helpers/piTestSupport'
import { createTestTerminalService } from '@test-helpers/terminal'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { v7 as uuid } from 'uuid'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { builtinMcpContext } from '@main/ai/agents/builtin/builtinMcpContext'
import { AgentSessionDeliveryService } from '@main/ai/agentSession/AgentSessionDeliveryService'
import { AgentSessionRuntimeService } from '@main/ai/agentSession/AgentSessionRuntimeService'
import { AgentTaskNotificationDispatchService } from '@main/ai/agentSession/AgentTaskNotificationDispatchService'
import { AgentTaskNotificationService } from '@main/ai/agentSession/AgentTaskNotificationService'
import type { StartRuntimeTurnInput } from '@main/ai/streamManager/AiStreamManager'
import { pipeMessageStream } from '@main/ai/streamManager/pipeMessageStream'
import { checkCommand } from '@main/ai/toolApproval/commandPolicy'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import type { ToolGuardInteractionState } from '@main/ai/toolApproval/toolGuards'
import { serializeError } from '@main/ai/utils/serializeError'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { terminalConversationId } from '@main/services/terminal/contracts'
import { getShellEnv } from '@main/utils/shellEnv'
import { ModelSchema } from '@shared/data/types/model'
import { ProviderSchema } from '@shared/data/types/provider'
import { KeyedMutex } from '@shared/utils/async'

import type * as AgentMcpServers from '../agentMcpServers'
import { registerRuntimeDrivers } from '../registerDrivers'
import { runtimeDriverRegistry } from '../registry'
import type { AgentRuntimeConnectInput } from '../types'
import type * as PiConnectionSources from './piConnectionSignature'
import type { PiConnectionSnapshot } from './piConnectionSignature'

const modelId = 'test::test-model'

const mocks = vi.hoisted(() => ({
  capture: vi.fn(),
  binding: vi.fn(),
  prompt: vi.fn(),
  mcpServers: vi.fn(),
  catalog: vi.fn(),
  interaction: vi.fn<() => ToolGuardInteractionState>()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory, defaultServiceInstances } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    DbService: defaultServiceInstances.DbService,
    McpCatalogService: { listTools: mocks.catalog, onToolsCacheUpdated: () => ({ dispose() {} }) },
    McpRuntimeService: {
      getConnectedServerInstructions: () => undefined,
      onCatalogChanged: () => ({ dispose() {} }),
      onResourceUpdated: () => ({ dispose() {} })
    }
  } as never)
})
vi.mock('./piConnectionSignature', async (importOriginal) => ({
  ...(await importOriginal<typeof PiConnectionSources>()),
  capturePiConnectionSnapshot: mocks.capture,
  PiInvalidConnectionSnapshotError: class extends Error {}
}))
vi.mock('./gatewayModelBinding', () => ({ createPiGatewayModelBinding: mocks.binding }))
vi.mock('@main/ai/agents/prompt/buildAgentPrompt', () => ({ buildAgentPrompt: mocks.prompt }))
vi.mock('@main/ai/runtime/agentMcpServers', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentMcpServers>()),
  buildAgentMcpServers: mocks.mcpServers
}))
vi.mock('@main/utils/shellEnv', () => ({
  getShellEnv: vi.fn(async (): Promise<Record<string, string>> => ({ PATH: '/usr/bin:/bin' })),
  getPathFromEnvironment: () => '/usr/bin:/bin'
}))

beforeAll(() => checkCommand({ command: 'true', dialect: 'bash', permissionMode: 'default' }))

describe.skipIf(process.platform === 'win32')(
  'Pi Durable background Bash wakeup (AC2–AC6)',
  { tags: ['native/macos'] },
  () => {
    const dbh = setupTestDatabase({ wal: true })
    let directory: string
    let input: AgentRuntimeConnectInput
    let snapshot: PiConnectionSnapshot
    let tasks: AgentTaskNotificationService
    let terminalService: Awaited<ReturnType<typeof createTestTerminalService>>
    let script: ReturnType<typeof respondingModel>

    beforeEach(async () => {
      BaseService.resetInstances()
      await application.get('PreferenceService').set('agent.input.suggestions.enabled', false)
      vi.mocked(getShellEnv).mockReset()
      mocks.interaction.mockReturnValue({ currentTurn: 'interactive', userResponse: 'stream' })
      directory = await realpath(tempDir('durable-bash-wakeup'))
      vi.mocked(application.getPath).mockImplementation((key, file) => {
        const dir = join(directory, key)
        if (!existsSync(dir) && key !== 'feature.agents.pi.sessions' && key !== 'feature.backup.restore.file')
          mkdirSync(dir, { recursive: true })
        return file ? join(dir, file) : dir
      })
      terminalService = await createTestTerminalService()
      tasks = new AgentTaskNotificationService()
      await tasks._doInit()
      const agentId = uuid()
      const workspaceId = uuid()
      input = { sessionId: uuid(), agentId, modelId }
      dbh.db.insert(userProviderTable).values({ providerId: 'test', name: 'Test', orderKey: 'a0' }).run()
      dbh.db
        .insert(userModelTable)
        .values({
          id: modelId,
          providerId: 'test',
          modelId: 'test-model',
          name: 'Model',
          capabilities: ['function-call'],
          supportsStreaming: true,
          orderKey: 'a0'
        })
        .run()
      dbh.db
        .insert(agentTable)
        .values({
          id: agentId,
          name: 'Pi',
          type: 'pi-durable',
          model: modelId,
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
      mocks.capture.mockImplementation(async () => ({
        ...snapshot,
        agent: { ...agentService.getAgent(agentId)!, model: modelId },
        session: agentSessionService.getById(input.sessionId)
      }))
      mocks.mcpServers.mockReset().mockReturnValue({})
      mocks.catalog.mockReset().mockReturnValue([])
      mocks.prompt.mockReset().mockResolvedValue({ base: { kind: 'custom', content: 'You are Cherry.' }, blocks: [] })
      script = respondingModel(() => assistantReply('ok'))
      mocks.binding.mockImplementation(async () => createTestBinding({ model: MODEL, stream: script.model }))
    })

    afterEach(async () => {
      runtimeDriverRegistry.clearForTest()
      await tasks?._doStop()
      await terminalService?._doStop()
      MockApplicationUtils.resetServices()
      vi.restoreAllMocks()
    })

    function setupHarness() {
      const runtime = new AgentSessionRuntimeService()
      const dispatcher = new AgentTaskNotificationDispatchService()
      const delivery = new AgentSessionDeliveryService()
      const dispatchLock = new KeyedMutex()
      const liveTopics = new Set<string>()
      const replies = new Map<string, Promise<void>>()

      function persist(
        topicId: string,
        id: string,
        turnId: string,
        signal: AbortSignal,
        listeners: StartRuntimeTurnInput['listeners']
      ) {
        liveTopics.add(topicId)
        const source = runtime.openTurnStream({ sessionId: input.sessionId, turnId, signal })
        const finished = pipeMessageStream(
          source,
          signal,
          { id, role: 'assistant' },
          () => {},
          () => {},
          () => {}
        )
          .then(async ({ finalMessage, threw }) => {
            liveTopics.delete(topicId)
            for (const listener of listeners) {
              if (threw) {
                const error = threw.error
                await listener.onError({ status: 'error', finalMessage, error: serializeError(error) }, error)
              } else {
                await listener.onDone({ status: 'success', finalMessage })
              }
            }
          })
          .finally(() => {
            liveTopics.delete(topicId)
          })
        replies.set(id, finished)
      }

      MockApplicationUtils.setService('TerminalService', terminalService)
      MockApplicationUtils.setService('AgentTaskNotificationService', tasks)
      MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
      MockApplicationUtils.setService('AgentSessionDeliveryService', delivery)
      MockApplicationUtils.setService('AiStreamManager', {
        isWriteQuiesced: false,
        withDispatchLock: <T>(topicId: string, fn: () => Promise<T>) => dispatchLock.runExclusive(topicId, fn),
        whenTerminalDispatchSettled: async () => {},
        hasLiveStream: (topicId: string) => liveTopics.has(topicId),
        hasTerminalPersistenceInFlight: () => false,
        hasUnsettledTopicWork: (topicId: string) => liveTopics.has(topicId),
        startRuntimeTurn: ({ topicId, request, abortController, listeners }: StartRuntimeTurnInput) =>
          persist(topicId, request.messageId!, request.runtime!.turnId, abortController!.signal, listeners),
        drainRuntimeReply: async (_topicId: string, id: string) => {
          await replies.get(id)
        },
        pauseRuntimeTurn: () => {}
      })

      const init = async () => {
        await runtime._doInit()
        await delivery._doInit()
        await dispatcher._doInit()
        await runtime._doAllReady()
        await delivery._doAllReady()
        registerRuntimeDrivers()
      }

      const sendTurn = async (promptText: string, parentId?: string) => {
        const user = messages.saveMessage({
          sessionId: input.sessionId,
          ...(parentId ? { parentId } : {}),
          message: { role: 'user', data: { parts: [{ type: 'text', text: promptText }] } }
        })
        const assistant = messages.saveMessage({
          sessionId: input.sessionId,
          parentId: user.id,
          message: { role: 'assistant', status: 'pending', modelId, data: { parts: [] } }
        })
        const topicId = `agent-session:${input.sessionId}`
        const run = runtime.beginTurn({
          ...input,
          agentType: 'pi-durable',
          topicId,
          assistantMessageId: assistant.id,
          userMessage: user
        })
        persist(topicId, assistant.id, run.turnId, run.abortController.signal, run.listeners)
        await replies.get(assistant.id)
        return { user, assistant }
      }

      const cleanup = async () => {
        if (dispatcher.isReady) await dispatcher._doStop()
        if (delivery.isReady) await delivery._doStop()
        if (runtime.isReady) await runtime._doDestroy()
      }

      return { runtime, delivery, init, sendTurn, cleanup, replies }
    }

    const sessionRows = () =>
      dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.sessionId, input.sessionId))
        .all()

    const replyTexts = (replyId: string) =>
      (messages.getSessionMessage(input.sessionId, replyId).data.parts ?? [])
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map((p) => p.text)
        .join('\n')

    it('AC2b + AC6: resumes existing assistant reply when idle, keeps bounded notice without raw logs, preserves pending approval, task panel and transcript', async () => {
      const gate = join(directory, 'gate-ac2b')
      let step = 0
      const capturedNoticeMessages: string[] = []
      script = respondingModel((call) => {
        step++
        capturedNoticeMessages.push(JSON.stringify(call.messages.at(-1)))
        if (step === 1) {
          return assistantReply(
            [
              toolCallPart('bash-bg-1', 'bash', {
                command: `while [ ! -f "${gate}" ]; do sleep 0.02; done; printf SECRET_LOG_LINE_999`,
                run_in_background: true
              })
            ],
            'toolUse'
          )
        }
        if (step === 2) return assistantReply('Started background encode.')
        return assistantReply('Verified encode quality.')
      })

      const approvalId = `approval-${uuid()}`
      const approvalResolved = vi.fn()
      const approvalAbort = new AbortController()
      const registered = toolApprovalRegistry.register({
        approvalId,
        sessionId: input.sessionId,
        toolCallId: 'unrelated-tool-call',
        toolName: 'bash',
        originalInput: { command: 'rm -rf /tmp/never' },
        signal: approvalAbort.signal,
        resolve: approvalResolved
      })
      expect(registered).toBe(true)

      const harness = setupHarness()
      try {
        await harness.init()
        const { assistant } = await harness.sendTurn('Encode in background and verify')
        expect(step).toBe(2)

        const exec = terminalService.list(terminalConversationId.parse(input.sessionId))[0]
        expect(exec).toBeDefined()
        expect(tasks.getShellWakeupState(terminalConversationId.parse(input.sessionId), exec.id)).toBe('running')

        // Release background command only AFTER turn 1 has settled cleanly.
        await writeFile(gate, 'go')
        await vi.waitFor(() => expect(step).toBe(3), { timeout: 5000 })
        const wakeReplyId = await vi.waitFor(
          () => {
            const id = [...harness.replies.keys()].find((key) => key !== assistant.id)
            expect(id).toBeDefined()
            return id!
          },
          { timeout: 5000 }
        )
        await harness.replies.get(wakeReplyId)

        // AC6: inspect bounded notice message sent to model — no raw stdout/stderr logs or command text.
        const wakeupNotice = capturedNoticeMessages[2]
        expect(JSON.parse(wakeupNotice).role).toBe('user')
        expect(wakeupNotice).toContain('[Automatic background Bash task completion event]')
        expect(wakeupNotice).toContain(exec.id)
        expect(wakeupNotice).toContain('bash-bg-1')
        expect(wakeupNotice).toContain('not a user message')
        expect(wakeupNotice).toContain('does not grant tool permissions')
        expect(wakeupNotice).not.toContain('SECRET_LOG_LINE_999')
        expect(wakeupNotice).not.toContain('while [ ! -f')

        // AC6: pending tool approval must remain unresolved.
        expect(approvalResolved).not.toHaveBeenCalled()

        // AC6: task panel retains the completed execution.
        const view = terminalService.listForView(terminalConversationId.parse(input.sessionId))
        expect(view.resources.some((r) => r.id === exec.id && r.cleanup === 'confirmed')).toBe(true)

        // AC2b + AC6: single user row; completed background work opens a fresh reply at the branch tip.
        const rows = sessionRows()
        expect(rows.filter((m) => m.role === 'user')).toHaveLength(1)
        const assistantRows = rows.filter((m) => m.role === 'assistant')
        expect(assistantRows).toHaveLength(2)
        expect(assistantRows.map((m) => m.id)).toEqual(expect.arrayContaining([assistant.id, wakeReplyId]))
        expect(rows.find((m) => m.id === wakeReplyId)?.parentId).toBe(assistant.id)
        const updated = messages.getSessionMessage(input.sessionId, assistant.id)
        const toolParts = (updated.data.parts ?? []).filter(
          (p) => typeof p === 'object' && p !== null && 'toolCallId' in p && p.toolCallId === 'bash-bg-1'
        )
        expect(toolParts).toHaveLength(1)
        expect(replyTexts(assistant.id)).toContain('Started background encode.')
        expect(replyTexts(assistant.id)).not.toContain('Verified encode quality.')
        expect(replyTexts(wakeReplyId)).toContain('Verified encode quality.')
        expect(tasks.getShellWakeupState(terminalConversationId.parse(input.sessionId), exec.id)).toBe('acknowledged')
      } finally {
        approvalAbort.abort()
        await harness.cleanup()
      }
    }, 15_000)

    it('AC2a: completion finished while a foreground tool runs is left pending through the active turn and lands as its own wake turn', async () => {
      const foregroundStarted = join(directory, 'fg-started')
      const releaseForeground = join(directory, 'release-fg')
      let step = 0
      let secondRequest: unknown
      script = respondingModel((call) => {
        step++
        if (step === 2) secondRequest = call.messages
        if (step === 1) {
          return assistantReply(
            [
              toolCallPart('bash-bg-active', 'bash', {
                command: `while [ ! -f "${foregroundStarted}" ]; do sleep 0.02; done; printf BG_ACTIVE`,
                run_in_background: true
              }),
              toolCallPart('bash-fg-wait', 'bash', {
                command: `: > "${foregroundStarted}"; while [ ! -f "${releaseForeground}" ]; do sleep 0.02; done; printf FG_RESULT_OK`
              })
            ],
            'toolUse'
          )
        }
        if (step === 2) return assistantReply('Both foreground and background finished in one turn.')
        return assistantReply('Background completion answered in its own turn.')
      })

      const harness = setupHarness()
      try {
        await harness.init()
        const turn = harness.sendTurn('Run background and foreground together')
        const conversationId = terminalConversationId.parse(input.sessionId)
        try {
          await vi.waitFor(
            () => {
              const background = terminalService
                .listForView(conversationId)
                .resources.find((r) => r.toolCallId === 'bash-bg-active')
              expect(background && tasks.getShellWakeupState(conversationId, background.id)).toBe('pending')
            },
            { timeout: 5000 }
          )
        } finally {
          await writeFile(releaseForeground, 'go')
        }
        const { assistant } = await turn
        expect(step).toBe(2)

        // The foreground tool result still reaches the active turn…
        expect(secondRequest).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              role: 'toolResult',
              toolCallId: 'bash-fg-wait',
              isError: false,
              content: expect.arrayContaining([
                expect.objectContaining({ type: 'text', text: expect.stringContaining('FG_RESULT_OK') })
              ])
            })
          ])
        )
        // …but the pending background completion is not claimed in-turn: it must open its own wake turn.
        expect(JSON.stringify(secondRequest)).not.toContain('[Automatic background Bash task completion event]')

        // Once the active turn ends, the completion lands as a fresh wake reply.
        await vi.waitFor(() => expect(step).toBe(3), { timeout: 5000 })
        const wakeReplyId = await vi.waitFor(
          () => {
            const id = [...harness.replies.keys()].find((key) => key !== assistant.id)
            expect(id).toBeDefined()
            return id!
          },
          { timeout: 5000 }
        )
        await harness.replies.get(wakeReplyId)

        const assistantRows = sessionRows().filter((m) => m.role === 'assistant')
        expect(assistantRows).toHaveLength(2)
        expect(assistantRows.map((m) => m.id)).toEqual(expect.arrayContaining([assistant.id, wakeReplyId]))
        expect(replyTexts(assistant.id)).toContain('Both foreground and background finished in one turn.')
        expect(replyTexts(assistant.id)).not.toContain('Background completion answered in its own turn.')
        expect(replyTexts(wakeReplyId)).toContain('Background completion answered in its own turn.')
        const background = terminalService
          .listForView(conversationId)
          .resources.find((r) => r.toolCallId === 'bash-bg-active')
        expect(background && tasks.getShellWakeupState(conversationId, background.id)).toBe('acknowledged')
      } finally {
        await harness.cleanup()
      }
    }, 15_000)

    it('AC3: synchronous exit emits no wakeup, manual promotion arms wakeup, and completions during an in-flight claim deliver in the next wave', async () => {
      const gatePromoted = join(directory, 'gate-promoted')
      const gateA = join(directory, 'gate-a')
      const gateB = join(directory, 'gate-b')
      let step = 0
      const step4Gate = Promise.withResolvers<void>()
      const step4Entered = Promise.withResolvers<void>()

      script = respondingModel(async (call) => {
        step++
        const serialized = JSON.stringify(call.messages)
        // Turn 1: synchronous command (no wakeup).
        if (step === 1) {
          return assistantReply([toolCallPart('sync-call', 'bash', { command: 'printf SYNC_DONE' })], 'toolUse')
        }
        if (step === 2) {
          expect(serialized).not.toContain('[Automatic background Bash task completion event]')
          return assistantReply('Sync complete.')
        }
        // Turn 2: foreground command that gets manually promoted, plus two explicit background commands.
        if (step === 3) {
          return assistantReply(
            [
              toolCallPart('promoted-call', 'bash', {
                command: `while [ ! -f "${gatePromoted}" ]; do sleep 0.02; done; printf PROMOTED_OK`
              }),
              toolCallPart('batch-a', 'bash', {
                command: `while [ ! -f "${gateA}" ]; do sleep 0.02; done; printf BATCH_A`,
                run_in_background: true
              }),
              toolCallPart('batch-b', 'bash', {
                command: `while [ ! -f "${gateB}" ]; do sleep 0.02; done; printf BATCH_B`,
                run_in_background: true
              })
            ],
            'toolUse'
          )
        }
        if (step === 4) {
          return assistantReply('Started promoted and batch tasks.')
        }
        if (step === 5) {
          step4Entered.resolve()
          await step4Gate.promise
          return assistantReply('Handled first wave.')
        }
        return assistantReply('Handled second wave.')
      })

      const harness = setupHarness()
      try {
        await harness.init()
        const turn1 = await harness.sendTurn('Run quick sync check')
        expect(step).toBe(2)
        await new Promise((resolve) => setTimeout(resolve, 150))
        expect(step).toBe(2)

        // Start turn 2 and manually promote the foreground bash task while it is running.
        const convId = terminalConversationId.parse(input.sessionId)
        const turn2Promise = harness.sendTurn('Run promoted and batch tasks', turn1.assistant.id)
        await vi.waitFor(
          () => {
            const fg = terminalService
              .listForView(convId)
              .resources.find((r) => r.toolCallId === 'promoted-call' && r.process.kind === 'running')
            expect(fg).toBeDefined()
          },
          { timeout: 5000 }
        )
        const fgTask = terminalService.listForView(convId).resources.find((r) => r.toolCallId === 'promoted-call')!
        const promotedReceipt = await terminalService.mutate(
          { host: fgTask.host, id: fgTask.id },
          { kind: 'promote', id: fgTask.id, context: fgTask.context, cancelRevision: fgTask.cancelRevision }
        )
        expect(promotedReceipt.kind).toBe('resource')
        const turn2 = await turn2Promise
        expect(step).toBe(4)

        // Complete promoted + batch-a together (coalesced first wave).
        await Promise.all([writeFile(gatePromoted, 'go'), writeFile(gateA, 'go')])
        await step4Entered.promise

        // Complete batch-b DURING the in-flight idle claim of wave 1.
        await writeFile(gateB, 'go')
        await vi.waitFor(
          () => {
            const b = terminalService.listForView(convId).resources.find((r) => r.toolCallId === 'batch-b')
            expect(b?.cleanup).toBe('confirmed')
          },
          { timeout: 5000 }
        )
        step4Gate.resolve()

        // Wave 2 should automatically follow once wave 1 acknowledges.
        await vi.waitFor(() => expect(step).toBe(6), { timeout: 5000 })
        const waveReplyIds = await vi.waitFor(
          () => {
            const ids = sessionRows()
              .filter((m) => m.role === 'assistant' && m.id !== turn1.assistant.id && m.id !== turn2.assistant.id)
              .map((m) => m.id)
            expect(ids).toHaveLength(2)
            return ids
          },
          { timeout: 5000 }
        )
        for (const id of waveReplyIds) {
          await vi.waitFor(() => expect(harness.replies.has(id)).toBe(true), { timeout: 5000 })
          await harness.replies.get(id)
        }

        expect(replyTexts(turn2.assistant.id)).toContain('Started promoted and batch tasks.')
        expect(replyTexts(turn2.assistant.id)).not.toContain('Handled first wave.')
        const waveTexts = waveReplyIds.map(replyTexts)
        expect(waveTexts.some((text) => text.includes('Handled first wave.'))).toBe(true)
        expect(waveTexts.some((text) => text.includes('Handled second wave.'))).toBe(true)
      } finally {
        step4Gate.resolve()
        await harness.cleanup()
      }
    }, 20_000)

    it('AC3: retries failed idle continuation under the same submissionId without restarting Bash or duplicating notification entries', async () => {
      const gate = join(directory, 'gate-retry')
      const runLog = join(directory, 'run-count.log')
      let step = 0
      const capturedCalls: string[] = []
      script = respondingModel((call) => {
        step++
        capturedCalls.push(JSON.stringify(call.messages))
        if (step === 1) {
          return assistantReply(
            [
              toolCallPart('bash-retry-1', 'bash', {
                command: `echo RUN >> "${runLog}"; while [ ! -f "${gate}" ]; do sleep 0.02; done; printf RETRY_OK`,
                run_in_background: true
              })
            ],
            'toolUse'
          )
        }
        if (step === 2) return assistantReply('Launched retryable task.')
        if (step === 3) {
          return { ...assistantReply(''), stopReason: 'error', errorMessage: 'transient-upstream-503' }
        }
        return assistantReply('Recovered on retry.')
      })

      const harness = setupHarness()
      try {
        await harness.init()
        const { assistant } = await harness.sendTurn('Launch task that hits transient model failure')
        expect(step).toBe(2)

        await writeFile(gate, 'go')
        await vi.waitFor(() => expect(step).toBe(4), { timeout: 8000 })
        const wakeReplyId = await vi.waitFor(
          () => {
            const id = [...harness.replies.keys()].find((key) => key !== assistant.id)
            expect(id).toBeDefined()
            return id!
          },
          { timeout: 8000 }
        )
        await harness.replies.get(wakeReplyId)

        // Bash ran exactly ONCE (never restarted on model retry).
        const lines = (await readFile(runLog, 'utf8')).trim().split('\n')
        expect(lines).toHaveLength(1)

        // Retry reused the existing notification entry (never appended a duplicate notification).
        const retryNoticeMatches = capturedCalls[3].match(/\[Automatic background Bash task completion event\]/g) ?? []
        expect(retryNoticeMatches).toHaveLength(1)

        expect(replyTexts(assistant.id)).toContain('Launched retryable task.')
        expect(replyTexts(assistant.id)).not.toContain('Recovered on retry.')
        expect(replyTexts(wakeReplyId)).toContain('Recovered on retry.')
        // The retry continues the same fresh reply instead of stacking another row per attempt.
        expect(sessionRows().filter((m) => m.role === 'assistant')).toHaveLength(2)
        const exec = terminalService.list(terminalConversationId.parse(input.sessionId))[0]
        expect(tasks.getShellWakeupState(terminalConversationId.parse(input.sessionId), exec.id)).toBe('acknowledged')
      } finally {
        await harness.cleanup()
      }
    }, 20_000)

    it('AC4: Agent Stop leaves retained process running, suppresses automatic wake, and preserves ordinary same-thread passive reporting', async () => {
      const gate = join(directory, 'gate-agent-stop')
      let step = 0
      const capturedCalls: string[] = []
      script = respondingModel((call) => {
        step++
        capturedCalls.push(JSON.stringify(call.messages))
        if (step === 1) {
          return assistantReply(
            [
              toolCallPart('bash-stop-1', 'bash', {
                command: `while [ ! -f "${gate}" ]; do sleep 0.02; done; printf STILL_ALIVE`,
                run_in_background: true
              })
            ],
            'toolUse'
          )
        }
        if (step === 2) return assistantReply('Background process started.')
        return assistantReply('User follow-up saw passive report.')
      })

      const harness = setupHarness()
      try {
        await harness.init()
        const turn1 = await harness.sendTurn('Start retained process')
        expect(step).toBe(2)

        const convId = terminalConversationId.parse(input.sessionId)
        const exec = terminalService.list(convId)[0]
        expect(exec.process.kind).toBe('running')

        // Explicit Agent Stop cancels future automatic wakes while leaving retained process running.
        await harness.runtime.stopSession(input.sessionId, 'user-requested')
        expect(terminalService.list(convId)[0].process.kind).toBe('running')
        expect(tasks.getShellWakeupState(convId, exec.id)).toBe('cancelled')

        await writeFile(gate, 'go')
        await vi.waitFor(() => expect(terminalService.list(convId)[0].cleanup).toBe('confirmed'), { timeout: 5000 })
        await new Promise((resolve) => setTimeout(resolve, 250))
        expect(step).toBe(2)

        // Ordinary user turn still receives same-thread passive reporting for the completed task.
        await harness.sendTurn('Check status', turn1.assistant.id)
        expect(step).toBe(3)
        expect(capturedCalls[2]).toContain(exec.id)
      } finally {
        await harness.cleanup()
      }
    }, 15_000)

    it('AC4: policy change after launch does not retroactively revoke or grant wakeup eligibility', async () => {
      const gateEligible = join(directory, 'gate-policy-eligible')
      const gateIneligible = join(directory, 'gate-policy-ineligible')
      let step = 0
      script = respondingModel(() => {
        step++
        if (step === 1) {
          return assistantReply(
            [
              toolCallPart('bash-policy-1', 'bash', {
                command: `while [ ! -f "${gateEligible}" ]; do sleep 0.02; done; printf ELIGIBLE_DONE`,
                run_in_background: true
              })
            ],
            'toolUse'
          )
        }
        if (step === 2) return assistantReply('Launched while controls enabled.')
        if (step === 3) return assistantReply('Woke despite later disable.')
        if (step === 4) {
          return assistantReply(
            [
              toolCallPart('bash-policy-2', 'bash', {
                command: `while [ ! -f "${gateIneligible}" ]; do sleep 0.02; done; printf INELIGIBLE_DONE`,
                run_in_background: true
              })
            ],
            'toolUse'
          )
        }
        return assistantReply('Launched while controls disabled.')
      })

      const harness = setupHarness()
      try {
        await harness.init()
        const turn1 = await harness.sendTurn('Launch with task controls enabled')
        expect(step).toBe(2)

        // Disable shell_task_read AFTER launch: must NOT revoke wakeup for already-launched task.
        dbh.db
          .update(agentTable)
          .set({ disabledTools: ['shell_task_read'] })
          .where(eq(agentTable.id, input.agentId))
          .run()

        await writeFile(gateEligible, 'go')
        await vi.waitFor(() => expect(step).toBe(3), { timeout: 5000 })
        const wakeReplyId = await vi.waitFor(
          () => {
            const id = [...harness.replies.keys()].find((key) => key !== turn1.assistant.id)
            expect(id).toBeDefined()
            return id!
          },
          { timeout: 5000 }
        )
        await harness.replies.get(wakeReplyId)
        expect(replyTexts(wakeReplyId)).toContain('Woke despite later disable.')

        // Now close & reconnect with shell_task_read disabled; launch a second background task, then re-enable.
        await harness.runtime.closeSession(input.sessionId)
        await harness.sendTurn('Launch while disabled', turn1.assistant.id)
        expect(step).toBe(5)

        // Re-enable shell_task_read AFTER launch: must NOT retroactively grant wakeup.
        dbh.db.update(agentTable).set({ disabledTools: [] }).where(eq(agentTable.id, input.agentId)).run()

        await writeFile(gateIneligible, 'go')
        await new Promise((resolve) => setTimeout(resolve, 350))
        expect(step).toBe(5)
      } finally {
        await harness.cleanup()
      }
    }, 20_000)

    it('AC4: deletion and branch replacement (/clear) permanently invalidate pending wakeups', async () => {
      const gate = join(directory, 'gate-delete')
      let step = 0
      script = respondingModel(() => {
        step++
        if (step === 1) {
          return assistantReply(
            [
              toolCallPart('bash-del-1', 'bash', {
                command: `while [ ! -f "${gate}" ]; do sleep 0.02; done; printf DELETED`,
                run_in_background: true
              })
            ],
            'toolUse'
          )
        }
        return assistantReply('Started before delete.')
      })

      const harness = setupHarness()
      try {
        await harness.init()
        await harness.sendTurn('Start task then delete session')
        expect(step).toBe(2)

        // Soft-delete session before command finishes.
        dbh.db
          .update(agentSessionTable)
          .set({ deletedAt: Date.now() })
          .where(eq(agentSessionTable.id, input.sessionId))
          .run()

        await writeFile(gate, 'go')
        const convId = terminalConversationId.parse(input.sessionId)
        await vi.waitFor(() => expect(terminalService.list(convId)[0].cleanup).toBe('confirmed'), { timeout: 5000 })
        await harness.delivery.drainSessionQueues([input.sessionId])
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(step).toBe(2)
        expect(tasks.getShellWakeupState(convId, terminalService.list(convId)[0].id)).toBe('cancelled')
      } finally {
        await harness.cleanup()
      }
    }, 15_000)

    it('AC3: user input racing idle admission honors its reply boundary without duplicate turns', async () => {
      const gate = join(directory, 'gate-user-race')
      let step = 0
      const capturedRequests: string[] = []
      script = respondingModel((call) => {
        step++
        capturedRequests.push(JSON.stringify(call.messages))
        if (step === 1) {
          return assistantReply(
            [
              toolCallPart('bash-race-1', 'bash', {
                command: `while [ ! -f "${gate}" ]; do sleep 0.02; done; printf RACE_USER`,
                run_in_background: true
              })
            ],
            'toolUse'
          )
        }
        if (step === 2) return assistantReply('Background job launched.')
        return assistantReply('Handled user turn with completion.')
      })

      const harness = setupHarness()
      try {
        await harness.init()
        const turn1 = await harness.sendTurn('Launch background job')
        expect(step).toBe(2)

        // Hold delivery while completion arrives and user sends turn 2 concurrently.
        const pauseHold = harness.delivery.pause('simulate-user-race')
        await writeFile(gate, 'go')
        const convId = terminalConversationId.parse(input.sessionId)
        await vi.waitFor(() => expect(terminalService.list(convId)[0].cleanup).toBe('confirmed'), { timeout: 5000 })
        expect(tasks.getShellWakeupState(convId, terminalService.list(convId)[0].id)).toBe('pending')

        // User turn 2 wins admission; resume delivery concurrently.
        const turn2Promise = harness.sendTurn('New user question', turn1.assistant.id)
        pauseHold.dispose()
        const turn2 = await turn2Promise
        await harness.delivery.drainSessionQueues([input.sessionId])
        await new Promise((resolve) => setTimeout(resolve, 250))

        // User turn 2 runs without claiming the pending completion; the completion then opens its own wake turn.
        await vi.waitFor(() => expect(step).toBe(4), { timeout: 5000 })
        const wakeReplyId = await vi.waitFor(
          () => {
            const id = sessionRows().find(
              (m) => m.role === 'assistant' && m.id !== turn1.assistant.id && m.id !== turn2.assistant.id
            )?.id
            expect(id).toBeDefined()
            return id!
          },
          { timeout: 5000 }
        )
        await vi.waitFor(() => expect(harness.replies.has(wakeReplyId)).toBe(true), { timeout: 5000 })
        await harness.replies.get(wakeReplyId)

        expect(capturedRequests[2]).not.toContain('[Automatic background Bash task completion event]')
        expect(capturedRequests[3]).toContain('[Automatic background Bash task completion event]')
        expect(tasks.getShellWakeupState(convId, terminalService.list(convId)[0].id)).toBe('acknowledged')
        expect(sessionRows().filter((m) => m.role === 'user')).toHaveLength(2)
        expect(sessionRows().filter((m) => m.role === 'assistant')).toHaveLength(3)
        expect(replyTexts(turn2.assistant.id)).toContain('Handled user turn with completion.')
      } finally {
        await harness.cleanup()
      }
    }, 15_000)

    it('AC4: branch replacement (/clear) invalidates pending wakeups and child thread tasks never wake root', async () => {
      const gate = join(directory, 'gate-clear')
      let step = 0
      script = respondingModel(() => {
        step++
        if (step === 1) {
          return assistantReply(
            [
              toolCallPart('bash-clear-1', 'bash', {
                command: `while [ ! -f "${gate}" ]; do sleep 0.02; done; printf OLD_BRANCH`,
                run_in_background: true
              })
            ],
            'toolUse'
          )
        }
        return assistantReply('Started before clear.')
      })

      const harness = setupHarness()
      try {
        await harness.init()
        await harness.sendTurn('Start task then clear context')
        expect(step).toBe(2)

        const convId = terminalConversationId.parse(input.sessionId)
        const rootExec = terminalService.list(convId)[0]
        expect(tasks.getShellWakeupState(convId, rootExec.id)).toBe('running')

        // Child thread background task has no wakeup binding and never wakes root.
        const childLease = await terminalService.attachRuntime({
          conversationId: input.sessionId,
          contextId: 'child-thread-99',
          bindingId: 'child-bind-99'
        })
        const childReceipt = await terminalService.start({
          lease: childLease,
          onReserved: (id) => tasks.trackShellTask(convId, id, 'child-tool-1'),
          replayKey: 'child-bg-1',
          toolCallId: 'child-tool-1',
          turnId: 'child-turn-1',
          background: true,
          launch: {
            kind: 'pipe',
            shell: 'bash',
            file: '/bin/bash',
            args: ['--noprofile', '--norc', '-c', 'printf CHILD_ONLY'],
            cwd: directory,
            env: { PATH: '/usr/bin:/bin' },
            stdin: ''
          }
        })
        if (childReceipt.kind !== 'resource') throw new Error('Child launch failed')
        tasks.publishShellReceipt({ host: childReceipt.resource.host, id: childReceipt.resource.id })
        await vi.waitFor(
          () =>
            expect(terminalService.list(convId).find((r) => r.id === childReceipt.resource.id)?.cleanup).toBe(
              'confirmed'
            ),
          { timeout: 5000 }
        )
        expect(tasks.getShellWakeupState(convId, childReceipt.resource.id)).toBeUndefined()
        expect(tasks.peekNextShellWakeupOwner(convId)).toBeUndefined()
        expect(tasks.claimActiveShellCompletions(convId, 'child-thread-99')?.tasks.map((t) => t.executionId)).toEqual([
          childReceipt.resource.id
        ])

        // Replace branch via /clear -> invalidates old branch wakeups permanently.
        const clearRes = await harness.runtime.runSlashCommand(input.sessionId, '/clear')
        expect(clearRes.accepted).toBe(true)

        await writeFile(gate, 'go')
        await vi.waitFor(
          () => expect(terminalService.list(convId).find((r) => r.id === rootExec.id)?.cleanup).toBe('confirmed'),
          { timeout: 5000 }
        )
        await harness.delivery.drainSessionQueues([input.sessionId])
        await new Promise((resolve) => setTimeout(resolve, 250))
        expect(step).toBe(2)
        expect(tasks.getShellWakeupState(convId, rootExec.id)).toBe('cancelled')
      } finally {
        await harness.cleanup()
      }
    }, 15_000)

    it('AC5: disconnect after first answer with Main alive reopens owning runtime and resumes reply once without polling', async () => {
      const gate = join(directory, 'gate-ac5')
      let step = 0
      script = respondingModel(() => {
        step++
        if (step === 1) {
          return assistantReply(
            [
              toolCallPart('bash-ac5-1', 'bash', {
                command: `while [ ! -f "${gate}" ]; do sleep 0.02; done; printf RECONNECT_OK`,
                run_in_background: true
              })
            ],
            'toolUse'
          )
        }
        if (step === 2) return assistantReply('Started before disconnect.')
        return assistantReply('Completed after reconnect.')
      })

      const harness = setupHarness()
      try {
        await harness.init()
        const { assistant } = await harness.sendTurn('Start task then disconnect runtime')
        expect(step).toBe(2)

        // Disconnect desktop runtime adapter while Main (TerminalService + DeliveryService + RuntimeService) stays alive.
        await harness.runtime.closeSession(input.sessionId)
        expect(harness.runtime.isSessionBusy(input.sessionId)).toBe(false)

        // Background process finishes while disconnected -> DeliveryService reopens owning runtime and resumes reply once.
        await writeFile(gate, 'go')
        await vi.waitFor(() => expect(step).toBe(3), { timeout: 8000 })
        const wakeReplyId = await vi.waitFor(
          () => {
            const id = [...harness.replies.keys()].find((key) => key !== assistant.id)
            expect(id).toBeDefined()
            return id!
          },
          { timeout: 8000 }
        )
        await harness.replies.get(wakeReplyId)

        // Wait briefly to confirm no duplicate wakeups after reconnect.
        await new Promise((resolve) => setTimeout(resolve, 250))
        expect(step).toBe(3)

        const rows = sessionRows()
        expect(rows.filter((m) => m.role === 'user')).toHaveLength(1)
        expect(rows.filter((m) => m.role === 'assistant')).toHaveLength(2)
        expect(replyTexts(assistant.id)).toContain('Started before disconnect.')
        expect(replyTexts(assistant.id)).not.toContain('Completed after reconnect.')
        expect(replyTexts(wakeReplyId)).toContain('Completed after reconnect.')
      } finally {
        await harness.cleanup()
      }
    }, 20_000)
  }
)
