import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { assistantWorkTable } from '@data/db/schemas/personalAssistant'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { publishPaOutput } from '@main/ai/agentSession/coordinatorEvents'
import { type CoordinatorAdmission, coordinatorService } from '@main/ai/agentSession/CoordinatorService'
import { invalidateCoordinatorApprovals } from '@main/ai/toolApproval/piCoordinatorApproval'
import { type DispatchDecision, toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { BaseService, Emitter } from '@main/core/lifecycle'
import { FileManager } from '@main/services/file'
import { projectPiCanonicalToolCall } from '@main/utils/builtinToolAdapter'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import type { AssistantEntry } from '@shared/data/api/schemas/personalAssistant'
import type { CherryMessagePart, FileUIPart } from '@shared/data/types/message'
import { createUniqueModelId } from '@shared/data/types/model'
import { readCherryMeta } from '@shared/data/types/uiParts'

import { ChannelAdapter, type SendMessageOptions } from '../ChannelAdapter'
import { channelMessageHandler } from '../ChannelMessageHandler'
import { PA_CHANNEL_OWNER_LOCKED_MESSAGE, PaChannelBridge, paChannelBridge } from '../PaChannelBridge'

class TestChannelAdapter extends ChannelAdapter {
  sendMessage = vi.fn<ChannelAdapter['sendMessage']>().mockResolvedValue(undefined)
  sendTypingIndicator = vi.fn<ChannelAdapter['sendTypingIndicator']>().mockResolvedValue(undefined)
  override sendFile = vi.fn<ChannelAdapter['sendFile']>().mockResolvedValue(undefined)
  override discardResponse = vi.fn<(_chatId: string, _opts?: SendMessageOptions) => void>()

  constructor(overrides: { agentId: string; channelId: string; connected?: boolean; notifyChatIds?: string[] }) {
    super({
      channelId: overrides.channelId,
      channelType: 'telegram',
      agentId: overrides.agentId,
      channelConfig: { bot_token: 'test-token' }
    })
    if (overrides.connected ?? true) this.markConnected()
    this.notifyChatIds = overrides.notifyChatIds ?? []
  }

  protected async performConnect(): Promise<void> {}
  protected async performDisconnect(): Promise<void> {}
}

function createMockAdapter(overrides: {
  agentId: string
  channelId: string
  connected?: boolean
  notifyChatIds?: string[]
}): TestChannelAdapter {
  return new TestChannelAdapter(overrides)
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 10))
}

describe('PaChannelBridge', () => {
  const dbh = setupTestDatabase()
  let managedRoot: string
  let fileManager: FileManager
  let bridge: PaChannelBridge
  let globalAgentId: string
  let mainSessionId: string
  let connectedAdapters: TestChannelAdapter[]
  let turnTerminalEmitter: Emitter<{ sessionId: string; assistantMessageId: string }>
  let mockDispatch: ReturnType<typeof vi.fn>
  let mockRunSlashCommand: ReturnType<typeof vi.fn>
  let mockRespondToolApproval: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    managedRoot = await mkdtemp(path.join(os.tmpdir(), 'pa-channel-bridge-'))
    await mkdir(path.join(managedRoot, 'files'), { recursive: true })
    vi.spyOn(application, 'getPath').mockImplementation((_key, filename) =>
      path.join(managedRoot, 'files', filename ?? '')
    )

    BaseService.resetInstances()
    toolApprovalRegistry.clear('test-setup')
    paChannelBridge.reset()
    bridge = new PaChannelBridge()

    fileManager = new FileManager()
    connectedAdapters = []
    turnTerminalEmitter = new Emitter<{ sessionId: string; assistantMessageId: string }>()

    mockDispatch = vi.fn().mockResolvedValue({ mode: 'started' })
    mockRunSlashCommand = vi.fn().mockResolvedValue({ accepted: true })
    mockRespondToolApproval = vi.fn((approvalId: string, decision: DispatchDecision) => {
      const dispatched = toolApprovalRegistry.dispatch(approvalId, decision)
      return dispatched ? { ok: true } : { ok: false, reason: 'rejected' }
    })

    MockApplicationUtils.setService('FileManager', fileManager)
    MockApplicationUtils.setService('WindowManager', {
      getWindow: vi.fn().mockReturnValue(undefined),
      getWindowType: vi.fn().mockReturnValue(undefined)
    })
    MockApplicationUtils.setService('ChannelManager', {
      getAgentAdapters: vi.fn((agentId: string) => connectedAdapters.filter((a) => a.agentId === agentId))
    })
    MockApplicationUtils.setService('AiStreamManager', {
      dispatch: mockDispatch,
      abort: vi.fn()
    })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      runSlashCommand: mockRunSlashCommand,
      respondToolApproval: mockRespondToolApproval,
      onTurnTerminal: turnTerminalEmitter.event
    })

    const model = createUniqueModelId('pa-channel-provider', 'model')
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'pa-channel-provider', name: 'PA', isEnabled: true, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: model,
        providerId: 'pa-channel-provider',
        modelId: 'model',
        name: 'model',
        orderKey: 'a0',
        capabilities: [],
        supportsStreaming: true
      })
      .run()
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.personal_assistant.model_id', model)

    const binding = personalAssistantService.ensureGlobal()
    globalAgentId = binding.agentId
    mainSessionId = binding.mainSessionId
  })

  afterEach(async () => {
    bridge.reset()
    paChannelBridge.reset()
    toolApprovalRegistry.clear('test-teardown')
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    MockMainPreferenceServiceUtils.resetMocks()
    BaseService.resetInstances()
    await rm(managedRoot, { recursive: true, force: true })
  })

  function createPaChannel(config: Record<string, unknown> = { bot_token: 'tg-token' }) {
    return agentChannelService.createChannel({
      type: 'telegram',
      name: 'PA Telegram',
      agentId: globalAgentId,
      workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM },
      config,
      isActive: true
    })
  }

  describe('fail-closed allowlist security guard', () => {
    it('rejects unconfigured channels (even with activeChatIds and notifyChatIds), pushes zero outbound messages/approvals, and still answers /whoami', async () => {
      const channel = createPaChannel({ bot_token: 'tg-token' })
      agentChannelService.addActiveChatId(channel.id, 'group-1')
      const adapter = createMockAdapter({
        agentId: globalAgentId,
        channelId: channel.id,
        connected: true,
        notifyChatIds: ['group-1']
      })
      connectedAdapters.push(adapter)

      // 1. Incoming message from group-1 is rejected fail-closed and never dispatched
      await bridge.handleIncoming(adapter, {
        chatId: 'group-1',
        userId: 'u-1',
        userName: 'Member',
        text: 'Hello PA'
      })
      expect(mockDispatch).not.toHaveBeenCalled()
      expect(adapter.sendMessage).toHaveBeenCalledWith('group-1', PA_CHANNEL_OWNER_LOCKED_MESSAGE, undefined)
      expect(PA_CHANNEL_OWNER_LOCKED_MESSAGE).toContain('/whoami')
      expect(PA_CHANNEL_OWNER_LOCKED_MESSAGE).toContain('allowed_chat_ids')
      expect(PA_CHANNEL_OWNER_LOCKED_MESSAGE).toContain('allowed_channel_ids')

      // 2. /whoami still replies with chatId and setup instructions via both handleCommand and handleIncoming
      adapter.sendMessage.mockClear()
      await bridge.handleCommand(adapter, {
        chatId: 'group-1',
        userId: 'u-1',
        userName: 'Member',
        command: 'whoami'
      })
      expect(adapter.sendMessage).toHaveBeenCalledWith(
        'group-1',
        expect.stringMatching(/group-1[\s\S]*allowed_chat_ids[\s\S]*allowed_channel_ids/),
        undefined
      )

      adapter.sendMessage.mockClear()
      await bridge.handleIncoming(adapter, {
        chatId: 'group-1',
        userId: 'u-1',
        userName: 'Member',
        text: '/whoami'
      })
      expect(mockDispatch).not.toHaveBeenCalled()
      expect(adapter.sendMessage).toHaveBeenCalledWith(
        'group-1',
        expect.stringMatching(/group-1[\s\S]*Not authorized/),
        undefined
      )

      // 3. Outbound publication and approval sync push ZERO messages to unconfigured channel
      adapter.sendMessage.mockClear()
      const entries: AssistantEntry[] = []
      vi.spyOn(assistantPublicationService, 'conversation').mockImplementation(() => ({
        entries: [...entries],
        work: []
      }))
      bridge.start()
      entries.push({
        id: 'secret-answer-1',
        kind: 'answer',
        text: 'Confidential briefing',
        createdAt: 1000,
        attachments: []
      })
      publishPaOutput(mainSessionId)

      toolApprovalRegistry.register({
        approvalId: 'unconfigured-approval-1',
        sessionId: mainSessionId,
        toolCallId: 'call-unconf',
        toolName: 'bash',
        originalInput: { command: 'ls' },
        resolve: () => {},
        coordinator: {
          contextId: 'ctx-unconf',
          turnRef: 'turn-unconf',
          preview: { kind: 'shell', shell: 'bash', command: 'ls', cwd: '/tmp', scope: 'sandbox', risks: [] },
          canApprove: () => true
        }
      })
      invalidateCoordinatorApprovals()
      await flushMicrotasks()

      expect(adapter.sendMessage).not.toHaveBeenCalled()
    })

    it('enforces allowed_chat_ids together with optional allowed_user_ids', async () => {
      const channel = agentChannelService.createChannel({
        type: 'wecom',
        name: 'PA WeCom',
        agentId: globalAgentId,
        workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM },
        config: {
          bot_id: 'wecom-bot',
          secret: 'wecom-secret',
          allowed_chat_ids: ['group:1'],
          allowed_user_ids: ['owner-u1']
        },
        isActive: true
      })
      const adapter = createMockAdapter({ agentId: globalAgentId, channelId: channel.id })

      // Allowed chat + allowed user -> admitted
      await bridge.handleIncoming(adapter, {
        chatId: 'group:1',
        userId: 'owner-u1',
        userName: 'Owner',
        text: 'Run status check'
      })
      expect(mockDispatch).toHaveBeenCalledTimes(1)

      // Allowed chat + unauthorized user -> rejected
      await bridge.handleIncoming(adapter, {
        chatId: 'group:1',
        userId: 'stranger-u2',
        userName: 'Stranger',
        text: 'Steal secrets'
      })
      expect(mockDispatch).toHaveBeenCalledTimes(1)
      expect(adapter.sendMessage).toHaveBeenCalledWith('group:1', PA_CHANNEL_OWNER_LOCKED_MESSAGE, undefined)

      // Unauthorized chat + allowed user -> rejected
      adapter.sendMessage.mockClear()
      await bridge.handleIncoming(adapter, {
        chatId: 'group:other',
        userId: 'owner-u1',
        userName: 'Owner',
        text: 'Wrong chat'
      })
      expect(mockDispatch).toHaveBeenCalledTimes(1)
      expect(adapter.sendMessage).toHaveBeenCalledWith('group:other', PA_CHANNEL_OWNER_LOCKED_MESSAGE, undefined)
    })
  })

  describe('inbound text & attachment admission without a desktop window', () => {
    it('routes text and file attachments to Global PA mainSessionId and passes assertInputTx via channelOwner', async () => {
      const channel = createPaChannel({ bot_token: 'tg-token', allowed_chat_ids: ['owner-chat'] })
      const adapter = createMockAdapter({ agentId: globalAgentId, channelId: channel.id })
      const fileContent = Buffer.from('quarterly report payload', 'utf8')

      let capturedAdmission: CoordinatorAdmission | undefined
      let capturedTopicId: string | undefined
      let assertedFileEntryId: string | undefined

      mockDispatch.mockImplementationOnce(async (_subscriber, request, admission: CoordinatorAdmission) => {
        capturedTopicId = request.topicId
        capturedAdmission = admission
        // Validate inside real CoordinatorService.assertInputTx with ZERO desktop windows open
        coordinatorService.assertInputTx(dbh.db, mainSessionId, admission)
        const filePart = (request.userMessageParts as CherryMessagePart[]).find(
          (part): part is FileUIPart => part.type === 'file'
        )
        assertedFileEntryId = filePart ? readCherryMeta(filePart)?.fileEntryId : undefined
        return { mode: 'started' }
      })

      const admitted = vi.fn()
      await bridge.handleIncoming(
        adapter,
        {
          chatId: 'owner-chat',
          userId: 'owner-1',
          userName: 'Owner',
          messageId: 'msg-42',
          text: 'Summarize this report',
          files: [
            {
              filename: 'q4-report.txt',
              media_type: 'text/plain',
              data: fileContent.toString('base64'),
              size: fileContent.length
            }
          ]
        },
        admitted
      )

      expect(admitted).toHaveBeenCalled()
      expect(capturedTopicId).toBe(buildAgentSessionTopicId(mainSessionId))
      expect(capturedAdmission?.recover).toBe(false)
      if (capturedAdmission && !capturedAdmission.recover) {
        expect(capturedAdmission.interactionWindowId).toBeUndefined()
        expect(capturedAdmission.channelOwner).toBeDefined()
        expect(capturedAdmission.uploadIds).toHaveLength(1)
      }
      expect(assertedFileEntryId).toBeDefined()
      // Upload was consumed on admission: re-asserting fails
      if (capturedAdmission && !capturedAdmission.recover) {
        expect(() => coordinatorService.assertInputTx(dbh.db, mainSessionId, capturedAdmission!)).toThrow()
      }
    })
  })

  describe('slash commands via ChannelMessageHandler delegation', () => {
    it('/new invokes /clear on fixed mainSessionId without creating a new ordinary session', async () => {
      const channel = createPaChannel({ bot_token: 'tg-token', allowed_chat_ids: ['owner-chat'] })
      const adapter = createMockAdapter({ agentId: globalAgentId, channelId: channel.id })
      const sessionsBefore = dbh.db.select({ id: agentSessionTable.id }).from(agentSessionTable).all().length

      await channelMessageHandler.handleCommand(adapter, {
        chatId: 'owner-chat',
        userId: 'owner-1',
        userName: 'Owner',
        command: 'new'
      })

      expect(mockRunSlashCommand).toHaveBeenCalledWith(mainSessionId, '/clear', undefined, undefined, 'clear')
      const sessionsAfter = dbh.db.select({ id: agentSessionTable.id }).from(agentSessionTable).all().length
      expect(sessionsAfter).toBe(sessionsBefore)
      expect(adapter.sendMessage).toHaveBeenCalledWith(
        'owner-chat',
        expect.stringContaining('fresh Personal Assistant context'),
        undefined
      )

      // Unauthorized chat cannot run /new or /compact, but /whoami and /help work
      await channelMessageHandler.handleCommand(adapter, {
        chatId: 'stranger-chat',
        userId: 's1',
        userName: 'Stranger',
        command: 'compact'
      })
      expect(mockRunSlashCommand).toHaveBeenCalledTimes(1)
      expect(adapter.sendMessage).toHaveBeenLastCalledWith('stranger-chat', PA_CHANNEL_OWNER_LOCKED_MESSAGE, undefined)

      await channelMessageHandler.handleCommand(adapter, {
        chatId: 'stranger-chat',
        userId: 's1',
        userName: 'Stranger',
        command: 'help'
      })
      expect(adapter.sendMessage).toHaveBeenLastCalledWith(
        'stranger-chat',
        expect.stringContaining('/approvals'),
        undefined
      )
    })
  })

  describe('idempotent outbound publication cursor', () => {
    it('skips pre-boot history and pushes new answer + attachment and notice exactly once with zero renderer windows', async () => {
      const channel = createPaChannel({ bot_token: 'tg-token', allowed_chat_ids: ['owner-chat'] })
      const adapter = createMockAdapter({ agentId: globalAgentId, channelId: channel.id, connected: true })
      connectedAdapters.push(adapter)

      const reportFile = await fileManager.createInternalEntry({
        source: 'bytes',
        data: Buffer.from('summary bytes', 'utf8'),
        name: 'summary',
        ext: 'txt',
        cleanupPolicy: 'delete_when_unreferenced'
      })

      const entries: AssistantEntry[] = [
        {
          id: 'preboot-answer-1',
          kind: 'answer',
          text: 'Historical pre-boot message',
          createdAt: 1000,
          attachments: []
        }
      ]
      vi.spyOn(assistantPublicationService, 'conversation').mockImplementation(() => ({
        entries: [...entries],
        work: []
      }))

      // Start bridge: bootstraps cursor with pre-boot entry
      bridge.start()
      await bridge.syncOutputs()
      expect(adapter.sendMessage).not.toHaveBeenCalled()

      // Commit a new answer with attachment + a scheduled notice
      entries.push(
        {
          id: 'live-answer-2',
          kind: 'answer',
          text: 'Fresh report ready',
          createdAt: 2000,
          attachments: [{ fileEntryId: reportFile.id, name: 'summary.txt', mediaType: 'text/plain' }]
        },
        {
          id: 'scheduled-notice-3',
          kind: 'notice',
          text: 'Morning briefing: all checks green',
          createdAt: 3000,
          attachments: []
        }
      )

      // Fire publishPaOutput repeatedly (including overlapping synchronous fires)
      publishPaOutput(mainSessionId)
      publishPaOutput(mainSessionId)
      turnTerminalEmitter.fire({ sessionId: mainSessionId, assistantMessageId: 'turn-1' })
      await flushMicrotasks()

      expect(adapter.sendMessage).toHaveBeenCalledTimes(2)
      expect(adapter.sendMessage).toHaveBeenNthCalledWith(1, 'owner-chat', 'Fresh report ready', undefined)
      expect(adapter.sendMessage).toHaveBeenNthCalledWith(
        2,
        'owner-chat',
        '[Briefing]\nMorning briefing: all checks green',
        undefined
      )
      expect(adapter.sendFile).toHaveBeenCalledTimes(1)
      expect(adapter.sendFile).toHaveBeenCalledWith(
        'owner-chat',
        expect.objectContaining({
          filename: 'summary.txt',
          media_type: 'text/plain',
          data: Buffer.from('summary bytes', 'utf8').toString('base64'),
          size: Buffer.from('summary bytes', 'utf8').length
        })
      )
    })
  })

  describe('remote approvals, worker questions, playbook proposals, and stale-index protection', () => {
    it('pushes approvals/questions, handles /approvals /ok /deny (with playbook proposal) /answer, and blocks stale #1', async () => {
      const channel = createPaChannel({ bot_token: 'tg-token', allowed_chat_ids: ['owner-chat'] })
      const adapter = createMockAdapter({ agentId: globalAgentId, channelId: channel.id, connected: true })
      connectedAdapters.push(adapter)

      // Create an active PA project and a work row so /deny records a Playbook rule proposal
      const projectDir = await mkdtemp(path.join(os.tmpdir(), 'pa-project-'))
      const workspace = agentWorkspaceService.findOrCreateByPath(projectDir, { name: 'Demo Project' })
      personalAssistantService.enableProject({ workspaceId: workspace.id })

      const workerAgentId = 'worker-agent-1'
      const workerSessionId = 'worker-session-1'
      dbh.db
        .insert(agentTable)
        .values({ id: workerAgentId, type: 'pi-durable', name: 'Coder', instructions: '', orderKey: 'a1' })
        .run()
      agentSessionService.createTx(
        dbh.db,
        workerSessionId,
        {
          agentId: workerAgentId,
          name: 'Worker',
          workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: workspace.id }
        },
        { type: 'conversation', purpose: 'worker' }
      )
      const now = Date.now()
      dbh.db
        .insert(assistantWorkTable)
        .values({
          deliveryId: 'delivery-proj-1',
          ownerSessionId: mainSessionId,
          sourceId: 'source-1',
          item: 1,
          workRef: 'work-ref-1',
          revision: 1,
          sessionId: workerSessionId,
          agentId: workerAgentId,
          workspaceId: workspace.id,
          title: 'Run CI checks',
          fingerprint: 'fp-1',
          createdAt: now
        })
        .run()

      bridge.start()

      // 1. Register shell approval A1 & fire coordinator approval event
      const decisions = new Map<string, DispatchDecision>()
      toolApprovalRegistry.register({
        approvalId: 'approval-1',
        sessionId: workerSessionId,
        toolCallId: 'call-1',
        toolName: 'bash',
        originalInput: { command: 'pnpm test' },
        resolve: (d) => decisions.set('approval-1', d),
        coordinator: {
          contextId: 'ctx-1',
          turnRef: 'turn-1',
          preview: {
            kind: 'shell',
            shell: 'bash',
            command: 'pnpm test',
            cwd: projectDir,
            scope: 'sandbox',
            risks: []
          },
          canApprove: () => true,
          worker: {
            ownerSessionId: mainSessionId,
            deliveryId: 'delivery-proj-1',
            rootDeliveryId: 'delivery-proj-1',
            source: { workRef: 'work-ref-1', workTitle: 'Run CI checks', agentName: 'Coder' },
            isCurrent: () => true
          }
        }
      })

      invalidateCoordinatorApprovals()
      await flushMicrotasks()

      expect(adapter.sendMessage).toHaveBeenCalledWith(
        'owner-chat',
        expect.stringContaining('[Approval #1] Run CI checks (Coder)')
      )
      expect(adapter.sendMessage).toHaveBeenCalledWith('owner-chat', expect.stringContaining('bash: pnpm test'))

      // 2. Register worker question Q1
      toolApprovalRegistry.register({
        approvalId: 'question-1',
        sessionId: workerSessionId,
        toolCallId: 'call-2',
        toolName: 'AskUserQuestion',
        originalInput: {},
        resolve: (d) => decisions.set('question-1', d),
        coordinator: {
          contextId: 'ctx-1',
          turnRef: 'turn-2',
          preview: {
            kind: 'question',
            questions: [
              {
                header: 'Database',
                question: 'Which database should we target?',
                options: [
                  { label: 'SQLite', description: 'Local embedded' },
                  { label: 'PostgreSQL', description: 'Remote server' }
                ],
                multiSelect: false
              }
            ]
          },
          canApprove: () => false,
          worker: {
            ownerSessionId: mainSessionId,
            deliveryId: 'delivery-proj-1',
            rootDeliveryId: 'delivery-proj-1',
            source: { workRef: 'work-ref-1', workTitle: 'Run CI checks', agentName: 'Coder' },
            isCurrent: () => true
          }
        }
      })

      invalidateCoordinatorApprovals()
      await flushMicrotasks()

      expect(adapter.sendMessage).toHaveBeenCalledWith(
        'owner-chat',
        expect.stringContaining('[Question #2] Run CI checks (Coder)')
      )

      // 3. /approvals lists both pending items and refreshes snapshot
      adapter.sendMessage.mockClear()
      await bridge.handleIncoming(adapter, {
        chatId: 'owner-chat',
        userId: 'owner-1',
        userName: 'Owner',
        text: '/approvals'
      })
      expect(adapter.sendMessage).toHaveBeenCalledWith(
        'owner-chat',
        expect.stringMatching(/\[Approval #1][\s\S]*\[Question #2]/),
        undefined
      )

      // 4. /answer 2 2 selects option #2 label ('PostgreSQL')
      await bridge.handleIncoming(adapter, {
        chatId: 'owner-chat',
        userId: 'owner-1',
        userName: 'Owner',
        text: '/answer 2 2'
      })
      expect(decisions.get('question-1')).toEqual({
        approved: true,
        updatedInput: { answers: { 'Which database should we target?': 'PostgreSQL' } }
      })

      // 5. /deny 1 Always run targeted tests -> denies A1 & records Playbook rule proposal on active project
      await bridge.handleIncoming(adapter, {
        chatId: 'owner-chat',
        userId: 'owner-1',
        userName: 'Owner',
        text: '/deny 1 Always run targeted tests'
      })
      expect(decisions.get('approval-1')).toEqual({
        approved: false,
        reason: 'Always run targeted tests',
        reasonSource: 'user'
      })
      const projectAfterDeny = personalAssistantService.resolveProject(workspace.id)
      expect(projectAfterDeny.ruleProposals).toEqual([
        expect.objectContaining({
          source: 'approval_denied',
          proposedRule: 'Always run targeted tests',
          workRef: 'work-ref-1'
        })
      ])

      // 6. Stale-index protection (monotonic numbering):
      // Register A_old as #3 via /approvals, settle it on Desktop, register A_new as #4, then send late /ok 3
      toolApprovalRegistry.register({
        approvalId: 'approval-old',
        sessionId: mainSessionId,
        toolCallId: 'call-3',
        toolName: 'bash',
        originalInput: { command: 'echo old' },
        resolve: (d) => decisions.set('approval-old', d),
        coordinator: {
          contextId: 'ctx-1',
          turnRef: 'turn-3',
          preview: {
            kind: 'shell',
            shell: 'bash',
            command: 'echo old',
            cwd: projectDir,
            scope: 'sandbox',
            risks: []
          },
          canApprove: () => true
        }
      })
      await bridge.handleIncoming(adapter, {
        chatId: 'owner-chat',
        userId: 'owner-1',
        userName: 'Owner',
        text: '/approvals'
      })

      // Desktop resolves approval-old before mobile responds
      toolApprovalRegistry.dispatch('approval-old', { approved: true })

      // Meanwhile a brand new risky approval arrives
      toolApprovalRegistry.register({
        approvalId: 'approval-new',
        sessionId: mainSessionId,
        toolCallId: 'call-4',
        toolName: 'bash',
        originalInput: { command: 'rm -rf dist' },
        resolve: (d) => decisions.set('approval-new', d),
        coordinator: {
          contextId: 'ctx-1',
          turnRef: 'turn-4',
          preview: {
            kind: 'shell',
            shell: 'bash',
            command: 'rm -rf dist',
            cwd: projectDir,
            scope: 'host',
            risks: ['destructive']
          },
          canApprove: () => true
        }
      })
      invalidateCoordinatorApprovals()
      await flushMicrotasks()

      // Late /ok 3 from mobile MUST NOT approve approval-new!
      adapter.sendMessage.mockClear()
      await bridge.handleIncoming(adapter, {
        chatId: 'owner-chat',
        userId: 'owner-1',
        userName: 'Owner',
        text: '/ok 3'
      })
      expect(decisions.has('approval-new')).toBe(false)
      expect(toolApprovalRegistry.peekCoordinatorApproval('approval-new')).toBeDefined()
      expect(adapter.sendMessage).toHaveBeenCalledWith(
        'owner-chat',
        expect.stringContaining('already resolved or expired'),
        undefined
      )

      // Approving #4 (the newly pushed monotonic index) succeeds cleanly
      await bridge.handleIncoming(adapter, {
        chatId: 'owner-chat',
        userId: 'owner-1',
        userName: 'Owner',
        text: '/ok 4'
      })
      expect(decisions.get('approval-new')).toEqual({ approved: true })

      await rm(projectDir, { recursive: true, force: true })
    })

    it('keeps approval sequence numbers monotonic across /approvals refreshes and blocks delayed /ok 1', async () => {
      const channel = createPaChannel({ bot_token: 'tg-token', allowed_chat_ids: ['owner-chat'] })
      const adapter = createMockAdapter({ agentId: globalAgentId, channelId: channel.id, connected: true })
      connectedAdapters.push(adapter)
      bridge.start()

      const decisions = new Map<string, DispatchDecision>()
      toolApprovalRegistry.register({
        approvalId: 'mono-1',
        sessionId: mainSessionId,
        toolCallId: 'call-mono-1',
        toolName: 'bash',
        originalInput: { command: 'echo first' },
        resolve: (d) => decisions.set('mono-1', d),
        coordinator: {
          contextId: 'ctx-mono',
          turnRef: 'turn-mono-1',
          preview: { kind: 'shell', shell: 'bash', command: 'echo first', cwd: '/tmp', scope: 'sandbox', risks: [] },
          canApprove: () => true
        }
      })
      toolApprovalRegistry.register({
        approvalId: 'mono-2',
        sessionId: mainSessionId,
        toolCallId: 'call-mono-2',
        toolName: 'bash',
        originalInput: { command: 'rm -rf dangerous' },
        resolve: (d) => decisions.set('mono-2', d),
        coordinator: {
          contextId: 'ctx-mono',
          turnRef: 'turn-mono-2',
          preview: {
            kind: 'shell',
            shell: 'bash',
            command: 'rm -rf dangerous',
            cwd: '/tmp',
            scope: 'host',
            risks: ['destructive']
          },
          canApprove: () => true
        }
      })
      invalidateCoordinatorApprovals()
      await flushMicrotasks()

      expect(adapter.sendMessage).toHaveBeenCalledWith('owner-chat', expect.stringContaining('[Approval #1]'))
      expect(adapter.sendMessage).toHaveBeenCalledWith('owner-chat', expect.stringContaining('[Approval #2]'))

      // Resolve #1 on Desktop
      toolApprovalRegistry.dispatch('mono-1', { approved: true })

      // /approvals must keep showing [Approval #2] and NOT renumber to [Approval #1]
      adapter.sendMessage.mockClear()
      await bridge.handleIncoming(adapter, {
        chatId: 'owner-chat',
        userId: 'owner-1',
        userName: 'Owner',
        text: '/approvals'
      })
      const listReply = adapter.sendMessage.mock.calls[0]?.[1] ?? ''
      expect(listReply).toContain('[Approval #2]')
      expect(listReply).not.toContain('[Approval #1]')

      // Delayed /ok 1 replies expired/resolved and does NOT approve #2
      adapter.sendMessage.mockClear()
      await bridge.handleIncoming(adapter, {
        chatId: 'owner-chat',
        userId: 'owner-1',
        userName: 'Owner',
        text: '/ok 1'
      })
      expect(decisions.has('mono-2')).toBe(false)
      expect(toolApprovalRegistry.peekCoordinatorApproval('mono-2')).toBeDefined()
      expect(adapter.sendMessage).toHaveBeenCalledWith(
        'owner-chat',
        expect.stringContaining('already resolved or expired'),
        undefined
      )

      // /ok 2 approves #2
      await bridge.handleIncoming(adapter, {
        chatId: 'owner-chat',
        userId: 'owner-1',
        userName: 'Owner',
        text: '/ok 2'
      })
      expect(decisions.get('mono-2')).toEqual({ approved: true })
    })

    it('persists approval sequence high-water mark across app restarts so stale pre-restart numbers never approve new requests', async () => {
      const channel = createPaChannel({ bot_token: 'tg-token', allowed_chat_ids: ['owner-chat'] })
      const adapter = createMockAdapter({ agentId: globalAgentId, channelId: channel.id, connected: true })
      connectedAdapters.push(adapter)

      bridge.start()
      const decisions = new Map<string, DispatchDecision>()

      // Pre-restart approval gets #1
      toolApprovalRegistry.register({
        approvalId: 'pre-restart-1',
        sessionId: mainSessionId,
        toolCallId: 'call-pre-1',
        toolName: 'bash',
        originalInput: { command: 'echo before' },
        resolve: (d) => decisions.set('pre-restart-1', d),
        coordinator: {
          contextId: 'ctx-restart',
          turnRef: 'turn-pre-1',
          preview: { kind: 'shell', shell: 'bash', command: 'echo before', cwd: '/tmp', scope: 'host', risks: [] },
          canApprove: () => true
        }
      })
      invalidateCoordinatorApprovals()
      await flushMicrotasks()
      expect(adapter.sendMessage).toHaveBeenCalledWith('owner-chat', expect.stringContaining('[Approval #1]'))
      toolApprovalRegistry.dispatch('pre-restart-1', { approved: true })

      // Simulate app restart with a brand new PaChannelBridge instance sharing the same SQLite app_state
      bridge.stop()
      const restartedBridge = new PaChannelBridge()
      restartedBridge.start()
      try {
        adapter.sendMessage.mockClear()
        toolApprovalRegistry.register({
          approvalId: 'post-restart-1',
          sessionId: mainSessionId,
          toolCallId: 'call-post-1',
          toolName: 'bash',
          originalInput: { command: 'rm -rf sensitive' },
          resolve: (d) => decisions.set('post-restart-1', d),
          coordinator: {
            contextId: 'ctx-restart',
            turnRef: 'turn-post-1',
            preview: {
              kind: 'shell',
              shell: 'bash',
              command: 'rm -rf sensitive',
              cwd: '/tmp',
              scope: 'host',
              risks: ['destructive']
            },
            canApprove: () => true
          }
        })
        invalidateCoordinatorApprovals()
        await flushMicrotasks()

        // Must continue at #2 (never wrap back to #1)
        expect(adapter.sendMessage).toHaveBeenCalledWith('owner-chat', expect.stringContaining('[Approval #2]'))
        expect(adapter.sendMessage).not.toHaveBeenCalledWith('owner-chat', expect.stringContaining('[Approval #1]'))

        // Delayed reply to pre-restart message "/ok 1" must NOT approve post-restart #2
        adapter.sendMessage.mockClear()
        await restartedBridge.handleIncoming(adapter, {
          chatId: 'owner-chat',
          userId: 'owner-1',
          userName: 'Owner',
          text: '/ok 1'
        })
        expect(decisions.has('post-restart-1')).toBe(false)
        expect(toolApprovalRegistry.peekCoordinatorApproval('post-restart-1')).toBeDefined()

        // Explicit "/ok 2" approves post-restart #2
        await restartedBridge.handleIncoming(adapter, {
          chatId: 'owner-chat',
          userId: 'owner-1',
          userName: 'Owner',
          text: '/ok 2'
        })
        expect(decisions.get('post-restart-1')).toEqual({ approved: true })
      } finally {
        restartedBridge.stop()
      }
    })

    it('does not swallow overdue or pre-flushed Morning Briefs across restart and fans out settings-driven flushes to IM', async () => {
      const { bufferQuietHoursItemTx } = await import('@data/services/paQuietHours')
      const { updatePaSettings } = await import('@data/services/paSettings')
      const { reconcilePaQuietHoursRuntime } = await import('@main/ai/agents/paQuietHoursRuntime')

      // Channel exists in DB (isActive = true), but adapter is NOT connected yet when brief flushes before restart.
      const channel = createPaChannel({ bot_token: 'tg-token', allowed_chat_ids: ['owner-chat'] })
      const adapter = createMockAdapter({ agentId: globalAgentId, channelId: channel.id, connected: true })

      updatePaSettings({ quietHours: { enabled: false, start: '23:00', end: '08:00' } })
      dbh.db.transaction((tx) => {
        bufferQuietHoursItemTx(tx, mainSessionId, {
          id: 'overnight-brief-item-1',
          title: 'Nightly report',
          text: 'All 42 checks passed overnight.',
          createdAt: Date.now() - 60_000
        })
      })

      // Routine desktop GET /pa/conversation must stay strictly read-only and never flush or push to IM.
      expect(assistantPublicationService.conversation().entries.some((e) => e.briefItems?.length)).toBe(false)

      // Runtime flushes the brief while the IM adapter is disconnected; then the app restarts before reconnect.
      expect(reconcilePaQuietHoursRuntime(mainSessionId)).toBe(true)
      expect(assistantPublicationService.conversation().entries.some((e) => e.briefItems?.length)).toBe(true)

      bridge.start()
      await flushMicrotasks()
      expect(adapter.sendMessage).not.toHaveBeenCalled()

      // Once the channel connects after restart, the pre-flushed Morning Brief is delivered once (not swallowed by preBootEntryIds).
      connectedAdapters.push(adapter)
      await bridge.notifyOutputs()
      await flushMicrotasks()
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
      expect(adapter.sendMessage).toHaveBeenCalledWith(
        'owner-chat',
        expect.stringContaining('All 42 checks passed overnight.'),
        undefined
      )

      // Subsequent syncs and a second restart do not duplicate the already-delivered brief.
      await bridge.notifyOutputs()
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)

      bridge.stop()
      const restartedBridge = new PaChannelBridge()
      restartedBridge.start()
      try {
        await restartedBridge.notifyOutputs()
        await flushMicrotasks()
        expect(adapter.sendMessage).toHaveBeenCalledTimes(1)

        // Settings-driven quiet-hours disable flushes buffered items and fans out to connected IM via agentService.onAgentUpdated.
        updatePaSettings({ quietHours: { enabled: true, start: '00:00', end: '23:59' } })
        dbh.db.transaction((tx) => {
          bufferQuietHoursItemTx(tx, mainSessionId, {
            id: 'settings-flush-item-1',
            title: 'Settings flush',
            text: 'Immediate summary after disabling quiet hours.',
            createdAt: Date.now()
          })
        })
        adapter.sendMessage.mockClear()
        updatePaSettings({ quietHours: { enabled: false, start: '00:00', end: '23:59' } })
        await flushMicrotasks()
        expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
        expect(adapter.sendMessage).toHaveBeenCalledWith(
          'owner-chat',
          expect.stringContaining('Immediate summary after disabling quiet hours.'),
          undefined
        )
      } finally {
        restartedBridge.stop()
      }
    })

    it('includes tool input parameters in remote approval prompts and distinguishes approved:false desktop-only denials', async () => {
      const channel = createPaChannel({ bot_token: 'tg-token', allowed_chat_ids: ['owner-chat'] })
      const adapter = createMockAdapter({ agentId: globalAgentId, channelId: channel.id, connected: true })
      connectedAdapters.push(adapter)

      bridge.start()
      toolApprovalRegistry.register({
        approvalId: 'tool-save-att',
        sessionId: mainSessionId,
        toolCallId: 'call-save-att',
        toolName: 'mcp__cherry_files__save_attachment',
        originalInput: { attachment: 'file_abc', output_path: '/tmp/report.pdf' },
        resolve: () => {},
        coordinator: {
          contextId: 'ctx-tool-preview',
          turnRef: 'turn-tool-preview',
          preview: {
            kind: 'tool',
            toolName: 'mcp__cherry_files__save_attachment',
            input: { attachment: 'file_abc', output_path: '/tmp/report.pdf' },
            canonicalTool: projectPiCanonicalToolCall('mcp__cherry_files__save_attachment', {
              attachment: 'file_abc',
              output_path: '/tmp/report.pdf'
            })
          },
          canApprove: () => true
        }
      })
      invalidateCoordinatorApprovals()
      await flushMicrotasks()

      expect(adapter.sendMessage).toHaveBeenCalledWith(
        'owner-chat',
        expect.stringContaining('output_path: /tmp/report.pdf')
      )
      expect(adapter.sendMessage).toHaveBeenCalledWith('owner-chat', expect.stringContaining('attachment: file_abc'))

      // Simulate agentConfigTool downgrading remote approval to { ok: true, approved: false }.
      mockRespondToolApproval.mockReturnValueOnce({ ok: true, approved: false })
      adapter.sendMessage.mockClear()
      await bridge.handleIncoming(adapter, {
        chatId: 'owner-chat',
        userId: 'owner-1',
        userName: 'Owner',
        text: '/ok 1'
      })
      expect(adapter.sendMessage).toHaveBeenCalledWith(
        'owner-chat',
        expect.stringContaining('Cherry Studio desktop app'),
        undefined
      )
      expect(adapter.sendMessage).not.toHaveBeenCalledWith('owner-chat', 'Approved.', undefined)
    })

    it('steps through multi-question AskUserQuestion prompts and executes burst-batched multiline commands sequentially', async () => {
      const channel = createPaChannel({ bot_token: 'tg-token', allowed_chat_ids: ['owner-chat'] })
      const adapter = createMockAdapter({ agentId: globalAgentId, channelId: channel.id, connected: true })
      connectedAdapters.push(adapter)

      bridge.start()
      const decisions = new Map<string, DispatchDecision>()

      // Register a 2-question AskUserQuestion plus two shell approvals.
      toolApprovalRegistry.register({
        approvalId: 'multi-q-1',
        sessionId: mainSessionId,
        toolCallId: 'call-multi-q',
        toolName: 'AskUserQuestion',
        originalInput: {},
        resolve: (d) => decisions.set('multi-q-1', d),
        coordinator: {
          contextId: 'ctx-q',
          turnRef: 'turn-q',
          preview: {
            kind: 'question',
            questions: [
              {
                question: 'Which environment?',
                header: 'Env',
                options: [
                  { label: 'Staging', description: 'Pre-prod' },
                  { label: 'Prod', description: 'Production' }
                ],
                multiSelect: false
              },
              {
                question: 'Run migrations?',
                header: 'DB',
                options: [
                  { label: 'Yes', description: 'Apply now' },
                  { label: 'No', description: 'Skip' }
                ],
                multiSelect: false
              }
            ]
          },
          worker: {
            deliveryId: 'del-multi-q',
            rootDeliveryId: 'del-multi-q',
            ownerSessionId: mainSessionId,
            source: { workRef: 'work-q', workTitle: 'Deploy', agentName: 'Coder' },
            isCurrent: () => true
          },
          canApprove: () => true
        }
      })
      toolApprovalRegistry.register({
        approvalId: 'burst-ok-1',
        sessionId: mainSessionId,
        toolCallId: 'call-burst-1',
        toolName: 'bash',
        originalInput: { command: 'echo 1' },
        resolve: (d) => decisions.set('burst-ok-1', d),
        coordinator: {
          contextId: 'ctx-b',
          turnRef: 'turn-b1',
          preview: { kind: 'shell', shell: 'bash', command: 'echo 1', cwd: '/tmp', scope: 'host', risks: [] },
          canApprove: () => true
        }
      })
      toolApprovalRegistry.register({
        approvalId: 'burst-ok-2',
        sessionId: mainSessionId,
        toolCallId: 'call-burst-2',
        toolName: 'bash',
        originalInput: { command: 'echo 2' },
        resolve: (d) => decisions.set('burst-ok-2', d),
        coordinator: {
          contextId: 'ctx-b',
          turnRef: 'turn-b2',
          preview: { kind: 'shell', shell: 'bash', command: 'echo 2', cwd: '/tmp', scope: 'host', risks: [] },
          canApprove: () => true
        }
      })
      invalidateCoordinatorApprovals()
      await flushMicrotasks()

      expect(adapter.sendMessage).toHaveBeenCalledWith('owner-chat', expect.stringContaining('[Question #1 (1/2)]'))

      // Answering Q1 alone must NOT settle the question yet; it prompts Q2.
      adapter.sendMessage.mockClear()
      await bridge.handleIncoming(adapter, {
        chatId: 'owner-chat',
        userId: 'owner-1',
        userName: 'Owner',
        text: '/answer 1 1'
      })
      expect(decisions.has('multi-q-1')).toBe(false)
      expect(adapter.sendMessage).toHaveBeenCalledWith(
        'owner-chat',
        expect.stringContaining('[Question #1 (2/2)]'),
        undefined
      )

      // Burst-batched multiline message (simulating ChannelMessageHandler 1s batcher) settles Q2 AND both shell approvals!
      adapter.sendMessage.mockClear()
      await bridge.handleIncoming(adapter, {
        chatId: 'owner-chat',
        userId: 'owner-1',
        userName: 'Owner',
        text: '/answer 1 2\n/ok 2\n/ok 3'
      })
      expect(decisions.get('multi-q-1')).toEqual({
        approved: true,
        updatedInput: { answers: { 'Which environment?': 'Staging', 'Run migrations?': 'No' } }
      })
      expect(decisions.get('burst-ok-1')).toEqual({ approved: true })
      expect(decisions.get('burst-ok-2')).toEqual({ approved: true })
    })

    it('retries failed channel output delivery per recipient without duplicating successful recipients and skips conversation() when no channels exist', async () => {
      // With zero active channels and zero connected adapters, syncOutputs must not reconstruct conversation().
      const convoSpy = vi.spyOn(assistantPublicationService, 'conversation')
      bridge.start()
      await bridge.notifyOutputs()
      expect(convoSpy).not.toHaveBeenCalled()

      const channel = createPaChannel({ bot_token: 'tg-token', allowed_chat_ids: ['chat-a', 'chat-b'] })
      const adapter = createMockAdapter({ agentId: globalAgentId, channelId: channel.id, connected: true })
      connectedAdapters.push(adapter)
      bridge.bootstrapCursor()

      const syntheticEntries: AssistantEntry[] = [
        {
          id: 'retry-entry-1',
          kind: 'answer',
          text: 'Deliverable ready',
          createdAt: Date.now(),
          attachments: []
        }
      ]
      convoSpy.mockReturnValue({ entries: syntheticEntries, work: [] })

      // First attempt: chat-a succeeds, chat-b fails transiently.
      adapter.sendMessage.mockImplementation(async (chatId) => {
        if (chatId === 'chat-b') throw new Error('temporary network timeout')
      })
      await bridge.notifyOutputs()
      await flushMicrotasks()
      expect(adapter.sendMessage).toHaveBeenCalledTimes(2)

      // Second attempt: chat-b succeeds; chat-a must NOT receive a duplicate.
      adapter.sendMessage.mockClear()
      adapter.sendMessage.mockResolvedValue(undefined)
      await bridge.notifyOutputs()
      await flushMicrotasks()
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
      expect(adapter.sendMessage).toHaveBeenCalledWith('chat-b', 'Deliverable ready', undefined)
      convoSpy.mockRestore()
    })
  })
})
