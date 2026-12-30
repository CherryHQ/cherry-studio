import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { eq } from 'drizzle-orm'
import mime from 'mime'

import { application } from '@application'
import { appStateTable } from '@data/db/schemas/appState'
import { agentChannelService as channelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { recordProjectRuleProposal } from '@data/services/assistantPlaybookProposals'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { markQuietHoursBriefTargetDelivered, readPendingQuietHoursBriefTargetsTx } from '@data/services/paQuietHours'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { loggerService } from '@logger'
import { onPaOutput } from '@main/ai/agentSession/coordinatorEvents'
import { coordinatorService } from '@main/ai/agentSession/CoordinatorService'
import type { StreamListener } from '@main/ai/streamManager'
import { onCoordinatorApprovalsChanged } from '@main/ai/toolApproval/piCoordinatorApproval'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import type { Disposable } from '@main/core/lifecycle'
import { t } from '@main/i18n'
import { consumePersonalAssistantChannelUploads, createPersonalAssistantChannelUpload } from '@main/services/file'
import type { FileAttachment } from '@main/utils/downloadAsBase64'
import type { AgentChannelEntity } from '@shared/data/api/schemas/agentChannels'
import type { AssistantEntry } from '@shared/data/api/schemas/personalAssistant'
import type { FileEntryId } from '@shared/data/types/file'
import type { CherryMessagePart, FileUIPart } from '@shared/data/types/message'
import { withCherryMeta } from '@shared/data/types/uiParts'

import type { ChannelAdapter, ChannelCommandEvent, ChannelMessageEvent, SendMessageOptions } from './ChannelAdapter'
import { sanitizeChannelOutputSilently } from './security/OutputSanitizer'

const logger = loggerService.withContext('PaChannelBridge')
const PA_CHANNEL_APPROVAL_SEQ_KEY = 'pa.channels.approval_seq'

function readPersistedApprovalSeqMap(): Record<string, number> {
  try {
    const dbService = application.getExisting('DbService')
    if (!dbService) return {}
    const row = dbService
      .getDb()
      .select({ value: appStateTable.value })
      .from(appStateTable)
      .where(eq(appStateTable.key, PA_CHANNEL_APPROVAL_SEQ_KEY))
      .get()
    if (!row?.value || typeof row.value !== 'object' || Array.isArray(row.value)) return {}
    const result: Record<string, number> = {}
    for (const [chatId, raw] of Object.entries(row.value as Record<string, unknown>)) {
      if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
        result[chatId] = raw
      }
    }
    return result
  } catch {
    return {}
  }
}

function readPersistedApprovalNextSeq(chatId: string): number {
  return readPersistedApprovalSeqMap()[chatId] ?? 1
}

function persistApprovalNextSeq(chatId: string, nextSeq: number): void {
  try {
    const dbService = application.getExisting('DbService')
    if (!dbService) return
    const now = Date.now()
    dbService.withWriteTx((tx) => {
      const row = tx
        .select({ value: appStateTable.value })
        .from(appStateTable)
        .where(eq(appStateTable.key, PA_CHANNEL_APPROVAL_SEQ_KEY))
        .get()
      const current: Record<string, number> = {}
      if (row?.value && typeof row.value === 'object' && !Array.isArray(row.value)) {
        for (const [key, raw] of Object.entries(row.value as Record<string, unknown>)) {
          if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
            current[key] = raw
          }
        }
      }
      if ((current[chatId] ?? 1) >= nextSeq) return
      current[chatId] = nextSeq
      tx.insert(appStateTable)
        .values({ key: PA_CHANNEL_APPROVAL_SEQ_KEY, value: current, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: appStateTable.key,
          set: { value: current, updatedAt: now }
        })
        .run()
    })
  } catch {
    // Best-effort persistence when DbService is unavailable in lightweight unit mocks.
  }
}

export const PA_CHANNEL_OWNER_LOCKED_MESSAGE =
  'Personal Assistant requires an explicit allowlist before accepting messages. Send /whoami to get this chat ID, then add it to allowed_chat_ids (or allowed_channel_ids for Discord/Slack) in Personal Assistant › Channels.'

const paChannelStreamListener: StreamListener = {
  id: 'personal-assistant-channel',
  onChunk() {},
  onDone() {},
  onPaused() {},
  onError() {},
  isAlive: () => false
}

type CoordinatorApprovalSnapshot = NonNullable<ReturnType<typeof toolApprovalRegistry.peekCoordinatorApproval>>

type ParsedRemoteCommand = {
  name: 'approvals' | 'pending' | 'ok' | 'approve' | 'deny' | 'reject' | 'answer'
  args: string
}

function normalizeIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((s) => s.trim())
}

function readChannelAllowlist(channel: AgentChannelEntity | null): string[] {
  if (!channel?.config || typeof channel.config !== 'object') return []
  const config = channel.config as Record<string, unknown>
  const chatIds = normalizeIdList(config.allowed_chat_ids)
  if (chatIds.length > 0) return chatIds
  return normalizeIdList(config.allowed_channel_ids)
}

function readChannelAllowedUsers(channel: AgentChannelEntity | null): string[] {
  if (!channel?.config || typeof channel.config !== 'object') return []
  const config = channel.config as Record<string, unknown>
  return normalizeIdList(config.allowed_user_ids)
}

function responseOptionsFor(
  event: Pick<ChannelMessageEvent | ChannelCommandEvent, 'messageId' | 'replyInThread'>
): SendMessageOptions | undefined {
  if (event.messageId === undefined && !event.replyInThread) return undefined
  return {
    ...(event.messageId !== undefined && { replyToMessageId: event.messageId }),
    ...(event.replyInThread && { replyInThread: true })
  }
}

const REMOTE_COMMAND_LINE_RE = /^\/(approvals|pending|ok|approve|deny|reject|answer)(?:\s+(.*))?$/i
const WHOAMI_LINE_RE = /^\/whoami(?:@\S+)?$/i

function parseRemoteCommands(text: string): ParsedRemoteCommand[] | undefined {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const firstNonEmptyIdx = lines.findIndex((line) => line.trim().length > 0)
  if (firstNonEmptyIdx === -1) return undefined
  if (!REMOTE_COMMAND_LINE_RE.test(lines[firstNonEmptyIdx].trim())) return undefined

  const commands: ParsedRemoteCommand[] = []
  for (let i = firstNonEmptyIdx; i < lines.length; i++) {
    const rawLine = lines[i]
    const trimmed = rawLine.trim()
    const match = REMOTE_COMMAND_LINE_RE.exec(trimmed)
    if (match) {
      commands.push({
        name: match[1].toLowerCase() as ParsedRemoteCommand['name'],
        args: (match[2] ?? '').trim()
      })
    } else if (commands.length > 0) {
      const current = commands[commands.length - 1]
      current.args = current.args ? `${current.args}\n${rawLine}` : rawLine
    }
  }
  for (const cmd of commands) {
    cmd.args = cmd.args.trim()
  }
  return commands.length > 0 ? commands : undefined
}

function isWhoamiMessage(text: string): boolean {
  const nonEmptyLines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  return nonEmptyLines.length > 0 && nonEmptyLines.every((line) => WHOAMI_LINE_RE.test(line))
}

function splitFirstToken(text: string): { first: string; rest: string } {
  const trimmed = text.trim()
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (!match) return { first: '', rest: '' }
  return { first: match[1], rest: (match[2] ?? '').trim() }
}

function targetChatIds(channel: AgentChannelEntity | null): string[] {
  if (!channel || !channel.isActive) return []
  return [...new Set(readChannelAllowlist(channel))]
}

const MAX_TOOL_INPUT_PREVIEW_KEYS = 6
const MAX_TOOL_INPUT_VALUE_LENGTH = 120

function formatToolInputValue(value: unknown): string {
  if (typeof value === 'string') {
    const singleLine = value.replace(/\s+/g, ' ').trim()
    if (singleLine.length <= MAX_TOOL_INPUT_VALUE_LENGTH) return singleLine
    return `${singleLine.slice(0, MAX_TOOL_INPUT_VALUE_LENGTH - 3)}... (${value.length} chars)`
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return String(value)
  }
  try {
    const serialized = JSON.stringify(value)
    if (serialized.length <= MAX_TOOL_INPUT_VALUE_LENGTH) return serialized
    return `${serialized.slice(0, MAX_TOOL_INPUT_VALUE_LENGTH - 3)}...`
  } catch {
    return String(value)
  }
}

function formatToolApprovalInputSummary(input: Record<string, unknown>): string[] {
  const entries = Object.entries(input).filter(([, value]) => value !== undefined)
  if (entries.length === 0) return []
  const lines = entries
    .slice(0, MAX_TOOL_INPUT_PREVIEW_KEYS)
    .map(([key, value]) => `  ${key}: ${formatToolInputValue(value)}`)
  if (entries.length > MAX_TOOL_INPUT_PREVIEW_KEYS) {
    lines.push(`  ... (+${entries.length - MAX_TOOL_INPUT_PREVIEW_KEYS} more)`)
  }
  return lines
}

function formatApprovalEntry(
  index: number,
  pending: CoordinatorApprovalSnapshot,
  partialAnswers?: Readonly<Record<string, string>>
): string {
  const source = pending.worker?.source
  const sourceParts = [source?.workTitle, source?.agentName ? `(${source.agentName})` : ''].filter(Boolean)
  const sourceLabel = sourceParts.join(' ')

  if (pending.preview.kind === 'question') {
    const total = pending.preview.questions.length
    const unansweredIdx = pending.preview.questions.findIndex((q) => !(q.question in (partialAnswers ?? {})))
    const qIndex = unansweredIdx >= 0 ? unansweredIdx : 0
    const currentQuestion = pending.preview.questions[qIndex]
    const progressTag = total > 1 ? ` (${qIndex + 1}/${total})` : ''
    const lines = [
      `[Question #${index}${progressTag}]${sourceLabel ? ` ${sourceLabel}` : ''}`,
      currentQuestion.question
    ]
    if (currentQuestion.options.length > 0) {
      currentQuestion.options.forEach((opt, i) => {
        lines.push(`${i + 1}. ${opt.label}${opt.description ? ` — ${opt.description}` : ''}`)
      })
    }
    lines.push(t('personal_assistant.channel.reply_answer_hint', { index }))
    return lines.join('\n')
  }

  const lines = [`[Approval #${index}]${sourceLabel ? ` ${sourceLabel}` : ''}`]
  switch (pending.preview.kind) {
    case 'shell': {
      const risks = pending.preview.risks.length > 0 ? ` [${pending.preview.risks.join(', ')}]` : ''
      lines.push(`${pending.preview.shell}: ${pending.preview.command}${risks}`)
      break
    }
    case 'tool':
      lines.push(`Tool: ${pending.preview.toolName}`)
      lines.push(...formatToolApprovalInputSummary(pending.preview.input))
      break
    case 'dispatch-work':
      lines.push(`Work: ${pending.preview.workTitle} (${pending.preview.agentName}, ${pending.preview.effect})`)
      break
    case 'preview-unavailable':
      lines.push(t('personal_assistant.channel.approval_action_required'))
      break
  }
  lines.push(t('personal_assistant.channel.reply_approval_hint', { index }))
  return lines.join('\n')
}

function formatPublicationText(entry: AssistantEntry): string {
  const raw = entry.text.trim()
  const sanitized = raw ? sanitizeChannelOutputSilently(raw).text.trim() : ''
  if (!sanitized) return ''
  if (entry.kind === 'notice') return `[Briefing]\n${sanitized}`
  if (entry.kind === 'progress') return `[Progress]\n${sanitized}`
  return sanitized
}

export class PaChannelBridge {
  private readonly disposables: Disposable[] = []
  private subscribed = false
  private runtimeSubscribed = false
  private cursorInitialized = false
  private readonly preBootEntryIds = new Set<string>()
  private readonly deliveredByTarget = new Map<string, Set<string>>()
  private readonly inFlightDeliveries = new Set<string>()
  private readonly notifiedApprovalIds = new Set<string>()
  private readonly partialQuestionAnswers = new Map<string, Record<string, string>>()
  private readonly approvalSeqByChat = new Map<
    string,
    { nextSeq: number; bySeq: Map<number, string>; seqById: Map<string, number> }
  >()
  private readonly lastReplyByTarget = new Map<string, SendMessageOptions>()
  private outputSendQueue: Promise<void> = Promise.resolve()
  private approvalSendQueue: Promise<void> = Promise.resolve()

  start(): void {
    this.ensureSubscribed()
    this.bootstrapCursor()
  }

  stop(): void {
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose()
    }
    this.subscribed = false
    this.runtimeSubscribed = false
  }

  reset(): void {
    this.stop()
    this.cursorInitialized = false
    this.preBootEntryIds.clear()
    this.deliveredByTarget.clear()
    this.inFlightDeliveries.clear()
    this.notifiedApprovalIds.clear()
    this.partialQuestionAnswers.clear()
    this.approvalSeqByChat.clear()
    this.lastReplyByTarget.clear()
    this.outputSendQueue = Promise.resolve()
    this.approvalSendQueue = Promise.resolve()
  }

  ensureSubscribed(): void {
    if (!this.subscribed) {
      this.subscribed = true
      this.disposables.push(
        onPaOutput(({ sessionId }) => {
          const binding = this.getGlobalBindingSafe()
          if (sessionId && binding && sessionId !== binding.mainSessionId) return
          void this.syncOutputs()
        }),
        onCoordinatorApprovalsChanged(() => {
          void this.syncApprovals()
        }),
        ...(typeof agentService.onAgentUpdated === 'function'
          ? [
              agentService.onAgentUpdated(({ agentId, updates }) => {
                if (updates.configuration && this.isGlobalPaChannelAgent(agentId)) {
                  queueMicrotask(() => {
                    void this.syncOutputs()
                  })
                }
              })
            ]
          : [])
      )
    }
    if (!this.runtimeSubscribed) {
      const runtime = application.getExisting('AgentSessionRuntimeService')
      if (runtime && typeof runtime.onTurnTerminal === 'function') {
        this.runtimeSubscribed = true
        this.disposables.push(
          runtime.onTurnTerminal((event) => {
            const binding = this.getGlobalBindingSafe()
            if (binding && event.sessionId === binding.mainSessionId) {
              void this.syncOutputs()
            }
          })
        )
      }
    }
    if (!this.cursorInitialized) {
      this.bootstrapCursor()
    }
  }

  bootstrapCursor(): boolean {
    if (this.cursorInitialized) return true
    const binding = this.getGlobalBindingSafe()
    if (!binding) return false
    if (
      !this.hasActiveGlobalChannel(binding.agentId) &&
      this.getConnectedGlobalAdapters(binding.agentId).length === 0
    ) {
      return false
    }
    try {
      const conversation = assistantPublicationService.conversation()
      for (const entry of conversation.entries) {
        this.preBootEntryIds.add(entry.id)
      }
      this.cursorInitialized = true
      return true
    } catch {
      return false
    }
  }

  notifyOutputs(): Promise<void> {
    this.ensureSubscribed()
    return this.syncOutputs()
  }

  isGlobalPaChannelAgent(agentId: string): boolean {
    if (!agentId) return false
    return this.getGlobalBindingSafe()?.agentId === agentId
  }

  isAuthorizedChat(channel: AgentChannelEntity | null, chatId: string, userId?: string): boolean {
    if (!channel || channel.isActive === false) return false
    const allowlist = readChannelAllowlist(channel)
    if (allowlist.length === 0 || !allowlist.includes(chatId)) return false
    const allowedUserIds = readChannelAllowedUsers(channel)
    const trimmedUserId = userId?.trim()
    if (allowedUserIds.length > 0 && trimmedUserId && !allowedUserIds.includes(trimmedUserId)) return false
    return true
  }

  private formatWhoamiMessage(channel: AgentChannelEntity | null, chatId: string, userId?: string): string {
    const authorized = this.isAuthorizedChat(channel, chatId, userId)
    const lines = [t('personal_assistant.channel.whoami_chat_id', { chatId })]
    if (userId?.trim()) {
      lines.push(t('personal_assistant.channel.whoami_user_id', { userId: userId.trim() }))
    }
    lines.push(
      '',
      authorized
        ? t('personal_assistant.channel.whoami_authorized')
        : t('personal_assistant.channel.whoami_unauthorized')
    )
    return lines.join('\n')
  }

  async handleIncoming(adapter: ChannelAdapter, message: ChannelMessageEvent, onAdmitted?: () => void): Promise<void> {
    this.ensureSubscribed()
    const replyOpts = responseOptionsFor(message)

    try {
      const channel = channelService.getChannel(adapter.channelId)
      if (isWhoamiMessage(message.text)) {
        onAdmitted?.()
        await adapter.sendMessage(
          message.chatId,
          this.formatWhoamiMessage(channel, message.chatId, message.userId),
          replyOpts
        )
        return
      }
      if (!this.isAuthorizedChat(channel, message.chatId, message.userId)) {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.owner_locked'), replyOpts)
        return
      }

      const binding = this.getGlobalBindingSafe()
      if (!binding) {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.unavailable'), replyOpts)
        return
      }

      const remoteCommands = parseRemoteCommands(message.text)
      if (remoteCommands) {
        for (const remoteCommand of remoteCommands) {
          await this.handleRemoteApprovalCommand(adapter, message, binding.mainSessionId, remoteCommand, replyOpts)
        }
        return
      }

      if (replyOpts) {
        this.lastReplyByTarget.set(`${adapter.channelId}:${message.chatId}`, replyOpts)
      }

      const channelOwner = {}
      const parts: CherryMessagePart[] = []
      const createdUploadIds: FileEntryId[] = []
      const retentionReleases: Disposable[] = []

      if (message.text.trim()) {
        parts.push({ type: 'text', text: message.text })
      }

      try {
        for (const image of message.images ?? []) {
          const ext = mime.getExtension(image.media_type) || 'png'
          const uploaded = await this.persistChannelAttachment(
            `image-${randomUUID()}.${ext}`,
            image.media_type,
            image.data,
            channelOwner
          )
          parts.push(uploaded.part)
          createdUploadIds.push(uploaded.entryId)
          if (uploaded.release) retentionReleases.push(uploaded.release)
        }
        for (const file of message.files ?? []) {
          const uploaded = await this.persistChannelAttachment(file.filename, file.media_type, file.data, channelOwner)
          parts.push(uploaded.part)
          createdUploadIds.push(uploaded.entryId)
          if (uploaded.release) retentionReleases.push(uploaded.release)
        }

        if (parts.length === 0) return

        adapter.sendTypingIndicator(message.chatId, replyOpts).catch(() => {})

        const result = await coordinatorService.submit(
          { userMessageParts: parts, channelOwner },
          paChannelStreamListener
        )
        onAdmitted?.()

        if (result.mode === 'blocked') {
          if (createdUploadIds.length) consumePersonalAssistantChannelUploads(channelOwner, createdUploadIds)
          await adapter.sendMessage(message.chatId, t('personal_assistant.channel.blocked'), replyOpts)
        }
      } catch (error) {
        if (createdUploadIds.length) consumePersonalAssistantChannelUploads(channelOwner, createdUploadIds)
        throw error
      } finally {
        for (const release of retentionReleases) release.dispose()
      }
    } catch (error) {
      logger.error('Failed to handle Personal Assistant channel message', {
        agentId: adapter.agentId,
        channelId: adapter.channelId,
        chatId: message.chatId,
        error: error instanceof Error ? error.message : String(error)
      })
      await adapter
        .sendMessage(message.chatId, t('personal_assistant.channel.request_error'), replyOpts)
        .catch(() => {})
    } finally {
      onAdmitted?.()
    }
  }

  async handleCommand(adapter: ChannelAdapter, command: ChannelCommandEvent, onAdmitted?: () => void): Promise<void> {
    this.ensureSubscribed()
    const replyOpts = responseOptionsFor(command)

    try {
      const channel = channelService.getChannel(adapter.channelId)
      if (command.command === 'whoami') {
        onAdmitted?.()
        await adapter.sendMessage(
          command.chatId,
          this.formatWhoamiMessage(channel, command.chatId, command.userId),
          replyOpts
        )
        return
      }

      if (command.command === 'help') {
        onAdmitted?.()
        await adapter.sendMessage(
          command.chatId,
          [
            t('personal_assistant.channel.help_title'),
            '',
            t('personal_assistant.channel.help_available_commands'),
            t('personal_assistant.channel.help_new'),
            t('personal_assistant.channel.help_compact'),
            t('personal_assistant.channel.help_approvals'),
            t('personal_assistant.channel.help_ok'),
            t('personal_assistant.channel.help_deny'),
            t('personal_assistant.channel.help_answer'),
            t('personal_assistant.channel.help_whoami')
          ].join('\n'),
          replyOpts
        )
        return
      }

      if (!this.isAuthorizedChat(channel, command.chatId, command.userId)) {
        await adapter.sendMessage(command.chatId, t('personal_assistant.channel.owner_locked'), replyOpts)
        return
      }

      const binding = this.getGlobalBindingSafe()
      if (!binding) {
        await adapter.sendMessage(command.chatId, t('personal_assistant.channel.unavailable'), replyOpts)
        return
      }

      const runtime = application.get('AgentSessionRuntimeService')
      if (command.command === 'new') {
        const result = await runtime.runSlashCommand(binding.mainSessionId, '/clear', undefined, undefined, 'clear')
        onAdmitted?.()
        const text = result.accepted
          ? (result.notice?.description ?? result.notice?.title ?? t('personal_assistant.channel.new_success'))
          : (result.notice?.description ?? result.notice?.title ?? t('personal_assistant.channel.new_busy'))
        await adapter.sendMessage(command.chatId, text, replyOpts)
        return
      }

      if (command.command === 'compact') {
        const result = await runtime.runSlashCommand(binding.mainSessionId, '/compact', undefined, undefined, 'compact')
        onAdmitted?.()
        const text = result.accepted
          ? (result.notice?.description ?? result.notice?.title ?? t('personal_assistant.channel.compact_success'))
          : (result.notice?.description ?? result.notice?.title ?? t('personal_assistant.channel.compact_busy'))
        await adapter.sendMessage(command.chatId, text, replyOpts)
      }
    } catch (error) {
      logger.error('Failed to handle Personal Assistant channel command', {
        agentId: adapter.agentId,
        channelId: adapter.channelId,
        command: command.command,
        error: error instanceof Error ? error.message : String(error)
      })
      await adapter
        .sendMessage(command.chatId, t('personal_assistant.channel.command_error'), replyOpts)
        .catch(() => {})
    } finally {
      onAdmitted?.()
    }
  }

  private hasActiveGlobalChannel(agentId: string): boolean {
    try {
      return channelService.listChannels({ agentId }).some((channel) => channel.isActive)
    } catch {
      return false
    }
  }

  private isDeliveredToTarget(targetKey: string, entryId: string): boolean {
    return this.deliveredByTarget.get(targetKey)?.has(entryId) === true
  }

  private markDeliveredToTarget(targetKey: string, entryId: string): void {
    let delivered = this.deliveredByTarget.get(targetKey)
    if (!delivered) {
      delivered = new Set<string>()
      this.deliveredByTarget.set(targetKey, delivered)
    }
    delivered.add(entryId)
  }

  private markPersistedBriefDelivered(entry: AssistantEntry, targetKey: string): void {
    if (!entry.briefItems?.length) return
    try {
      const dbService = application.getExisting('DbService')
      if (dbService) {
        markQuietHoursBriefTargetDelivered(dbService, entry.id, targetKey)
      }
    } catch {
      // Best-effort persistence when DbService is unavailable in lightweight mocks.
    }
  }

  async syncOutputs(): Promise<void> {
    const binding = this.getGlobalBindingSafe()
    if (!binding) return

    const adapters = this.getConnectedGlobalAdapters(binding.agentId)
    const hasActive = this.hasActiveGlobalChannel(binding.agentId)
    if (adapters.length === 0 && !hasActive) {
      this.cursorInitialized = false
      this.preBootEntryIds.clear()
      this.deliveredByTarget.clear()
      this.inFlightDeliveries.clear()
      return
    }
    if (!this.cursorInitialized) {
      this.bootstrapCursor()
      return
    }
    if (adapters.length === 0) return

    const activeTargets: Array<{ adapter: ChannelAdapter; chatId: string; targetKey: string }> = []
    for (const adapter of adapters) {
      const channel = channelService.getChannel(adapter.channelId)
      for (const chatId of targetChatIds(channel)) {
        activeTargets.push({ adapter, chatId, targetKey: `${adapter.channelId}:${chatId}` })
      }
    }
    if (activeTargets.length === 0) return

    let entries: AssistantEntry[]
    try {
      entries = assistantPublicationService.conversation().entries
    } catch {
      return
    }

    const dbService = application.getExisting('DbService')
    const pendingBriefTargets = dbService
      ? readPendingQuietHoursBriefTargetsTx(dbService.getDb(), binding.mainSessionId)
      : new Map<string, Set<string>>()

    const planned: Array<{
      entry: AssistantEntry
      targets: Array<{ adapter: ChannelAdapter; chatId: string; targetKey: string }>
    }> = []
    for (const entry of entries) {
      if (entry.kind === 'input') continue
      const isPreBoot = this.preBootEntryIds.has(entry.id)
      const pendingTargetsForBrief = pendingBriefTargets.get(entry.id)
      const remainingTargets = activeTargets.filter(({ targetKey }) => {
        if (isPreBoot && !pendingTargetsForBrief?.has(targetKey)) return false
        if (this.isDeliveredToTarget(targetKey, entry.id)) return false
        return !this.inFlightDeliveries.has(`${targetKey}\0${entry.id}`)
      })
      if (remainingTargets.length === 0) continue
      for (const { targetKey } of remainingTargets) {
        this.inFlightDeliveries.add(`${targetKey}\0${entry.id}`)
      }
      planned.push({ entry, targets: remainingTargets })
    }
    if (planned.length === 0) return

    const delivery = this.outputSendQueue.then(() => this.deliverOutputs(planned))
    this.outputSendQueue = delivery.catch(() => {})
    return delivery
  }

  private async deliverOutputs(
    planned: Array<{
      entry: AssistantEntry
      targets: Array<{ adapter: ChannelAdapter; chatId: string; targetKey: string }>
    }>
  ): Promise<void> {
    for (const { entry, targets } of planned) {
      const text = formatPublicationText(entry)
      const preparedAttachments = await this.loadPublicationAttachments(entry.attachments)
      if (!text && preparedAttachments.length === 0) {
        for (const { targetKey } of targets) {
          this.markDeliveredToTarget(targetKey, entry.id)
          this.markPersistedBriefDelivered(entry, targetKey)
          this.inFlightDeliveries.delete(`${targetKey}\0${entry.id}`)
        }
        continue
      }

      for (const { adapter, chatId, targetKey } of targets) {
        const flightKey = `${targetKey}\0${entry.id}`
        if (this.isDeliveredToTarget(targetKey, entry.id)) {
          this.inFlightDeliveries.delete(flightKey)
          continue
        }
        const replyOpts = entry.kind !== 'notice' ? this.lastReplyByTarget.get(targetKey) : undefined
        try {
          if (text) {
            await adapter.sendMessage(chatId, text, replyOpts)
          }
          const failedAttachments: string[] = []
          for (const item of preparedAttachments) {
            if (!item.file) {
              failedAttachments.push(item.name)
              continue
            }
            try {
              await adapter.sendFile(chatId, item.file)
            } catch {
              failedAttachments.push(item.name)
            }
          }
          if (failedAttachments.length > 0) {
            await adapter.sendMessage(
              chatId,
              t('personal_assistant.channel.attachments_fallback', { names: failedAttachments.join(', ') }),
              replyOpts
            )
          }
          this.markDeliveredToTarget(targetKey, entry.id)
          this.markPersistedBriefDelivered(entry, targetKey)
        } catch (error) {
          logger.warn('Failed to forward Personal Assistant output to channel', {
            channelId: adapter.channelId,
            chatId,
            entryId: entry.id,
            error: error instanceof Error ? error.message : String(error)
          })
        } finally {
          this.inFlightDeliveries.delete(flightKey)
        }
      }
    }
  }

  async syncApprovals(): Promise<void> {
    const binding = this.getGlobalBindingSafe()
    if (!binding) return

    const activeIds = toolApprovalRegistry.listCoordinatorApprovalIds(binding.mainSessionId)
    const activeSet = new Set(activeIds)
    for (const id of [...this.notifiedApprovalIds]) {
      if (!activeSet.has(id)) this.notifiedApprovalIds.delete(id)
    }
    for (const id of [...this.partialQuestionAnswers.keys()]) {
      if (!activeSet.has(id)) this.partialQuestionAnswers.delete(id)
    }

    const newlyArrived = activeIds.filter((id) => !this.notifiedApprovalIds.has(id))
    if (newlyArrived.length === 0) return

    for (const id of newlyArrived) {
      this.notifiedApprovalIds.add(id)
    }

    const adapters = this.getConnectedGlobalAdapters(binding.agentId)
    if (adapters.length === 0) return

    const delivery = this.approvalSendQueue.then(() =>
      this.deliverApprovals(newlyArrived, binding.mainSessionId, adapters)
    )
    this.approvalSendQueue = delivery.catch(() => {})
    return delivery
  }

  private assignApprovalSeq(chatId: string, approvalId: string): number {
    let state = this.approvalSeqByChat.get(chatId)
    if (!state) {
      state = { nextSeq: readPersistedApprovalNextSeq(chatId), bySeq: new Map(), seqById: new Map() }
      this.approvalSeqByChat.set(chatId, state)
    }
    const existing = state.seqById.get(approvalId)
    if (existing !== undefined) return existing
    const seq = state.nextSeq++
    persistApprovalNextSeq(chatId, state.nextSeq)
    state.bySeq.set(seq, approvalId)
    state.seqById.set(approvalId, seq)
    if (state.bySeq.size > 1000) {
      for (const [oldSeq, oldId] of state.bySeq) {
        if (state.bySeq.size <= 1000) break
        if (oldId === approvalId || toolApprovalRegistry.peekCoordinatorApproval(oldId)) continue
        state.bySeq.delete(oldSeq)
        state.seqById.delete(oldId)
      }
    }
    return seq
  }

  private async deliverApprovals(
    newlyArrived: string[],
    mainSessionId: string,
    adapters: ChannelAdapter[]
  ): Promise<void> {
    for (const adapter of adapters) {
      const channel = channelService.getChannel(adapter.channelId)
      const chatIds = targetChatIds(channel)
      for (const chatId of chatIds) {
        for (const approvalId of newlyArrived) {
          const pending = this.currentGlobalApproval(approvalId, mainSessionId)
          if (!pending) continue
          const seq = this.assignApprovalSeq(chatId, approvalId)
          const text = sanitizeChannelOutputSilently(
            formatApprovalEntry(seq, pending, this.partialQuestionAnswers.get(approvalId))
          ).text
          try {
            await adapter.sendMessage(chatId, text)
          } catch (error) {
            logger.warn('Failed to push approval prompt to channel', {
              channelId: adapter.channelId,
              chatId,
              approvalId,
              error: error instanceof Error ? error.message : String(error)
            })
          }
        }
      }
    }
  }

  private async handleRemoteApprovalCommand(
    adapter: ChannelAdapter,
    message: ChannelMessageEvent,
    mainSessionId: string,
    command: ParsedRemoteCommand,
    replyOpts?: SendMessageOptions
  ): Promise<void> {
    if (command.name === 'approvals' || command.name === 'pending') {
      const activeEntries = toolApprovalRegistry
        .listCoordinatorApprovalIds(mainSessionId)
        .map((id) => {
          const pending = this.currentGlobalApproval(id, mainSessionId)
          return pending ? { id, pending } : undefined
        })
        .filter((entry): entry is { id: string; pending: CoordinatorApprovalSnapshot } => Boolean(entry))
        .map(({ id, pending }) => ({
          id,
          seq: this.assignApprovalSeq(message.chatId, id),
          pending
        }))
        .sort((a, b) => a.seq - b.seq)
      if (activeEntries.length === 0) {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.no_pending_approvals'), replyOpts)
        return
      }
      const text = activeEntries
        .map(({ id, seq, pending }) => formatApprovalEntry(seq, pending, this.partialQuestionAnswers.get(id)))
        .join('\n\n')
      await adapter.sendMessage(message.chatId, sanitizeChannelOutputSilently(text).text, replyOpts)
      return
    }

    if (command.name === 'ok' || command.name === 'approve') {
      const { first } = splitFirstToken(command.args)
      const resolved = this.resolveApprovalTarget(message.chatId, mainSessionId, first || undefined)
      if (resolved.kind === 'ambiguous') {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.multiple_approvals_ok'), replyOpts)
        return
      }
      if (resolved.kind === 'missing') {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.approval_missing'), replyOpts)
        return
      }
      const pending = this.currentGlobalApproval(resolved.approvalId, mainSessionId)
      if (!pending) {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.approval_expired'), replyOpts)
        return
      }
      if (pending.preview.kind === 'question') {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.item_is_question'), replyOpts)
        return
      }
      if (!pending.canApprove()) {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.approval_context_changed'), replyOpts)
        return
      }
      const result = application.get('AgentSessionRuntimeService').respondToolApproval(resolved.approvalId, {
        approved: true
      })
      if (result.ok && result.approved === false) {
        this.notifiedApprovalIds.delete(resolved.approvalId)
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.approval_requires_desktop'), replyOpts)
      } else if (result.ok) {
        this.notifiedApprovalIds.delete(resolved.approvalId)
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.approved'), replyOpts)
      } else {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.approval_expired'), replyOpts)
      }
      return
    }

    if (command.name === 'deny' || command.name === 'reject') {
      const { first, rest } = splitFirstToken(command.args)
      const hasExplicitTarget = first.length > 0 && this.isExplicitApprovalRef(message.chatId, mainSessionId, first)
      const ref = hasExplicitTarget ? first : undefined
      const reason = (hasExplicitTarget ? rest : command.args).trim() || undefined

      const resolved = this.resolveApprovalTarget(message.chatId, mainSessionId, ref)
      if (resolved.kind === 'ambiguous') {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.multiple_approvals_deny'), replyOpts)
        return
      }
      if (resolved.kind === 'missing') {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.approval_missing'), replyOpts)
        return
      }
      const pending = this.currentGlobalApproval(resolved.approvalId, mainSessionId)
      if (!pending) {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.approval_expired'), replyOpts)
        return
      }

      let ok = false
      if (pending.preview.kind === 'question') {
        ok = Boolean(
          toolApprovalRegistry.dispatchWorkerQuestion(resolved.approvalId, {
            approved: false,
            ...(reason && { reason }),
            reasonSource: 'user'
          })
        )
      } else {
        ok = application.get('AgentSessionRuntimeService').respondToolApproval(resolved.approvalId, {
          approved: false,
          ...(reason && { reason }),
          ...(reason && { reasonSource: 'user' as const })
        }).ok
      }

      if (!ok) {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.approval_expired'), replyOpts)
        return
      }

      this.notifiedApprovalIds.delete(resolved.approvalId)
      this.partialQuestionAnswers.delete(resolved.approvalId)
      if (reason && pending.worker) {
        this.recordDenialRuleProposal(pending.worker, reason)
      }
      await adapter.sendMessage(
        message.chatId,
        reason
          ? t('personal_assistant.channel.denied_with_reason', { reason })
          : t('personal_assistant.channel.denied'),
        replyOpts
      )
      return
    }

    if (command.name === 'answer') {
      if (!command.args) {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.answer_usage'), replyOpts)
        return
      }
      const { first, rest } = splitFirstToken(command.args)
      const hasExplicitTarget = rest.length > 0 && this.isExplicitApprovalRef(message.chatId, mainSessionId, first)
      const ref = hasExplicitTarget ? first : undefined
      const replyText = (hasExplicitTarget ? rest : command.args).trim()
      if (!replyText) {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.answer_usage'), replyOpts)
        return
      }

      const resolved = this.resolveApprovalTarget(message.chatId, mainSessionId, ref)
      if (resolved.kind === 'ambiguous') {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.multiple_questions_answer'), replyOpts)
        return
      }
      if (resolved.kind === 'missing') {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.question_missing'), replyOpts)
        return
      }
      const pending = this.currentGlobalApproval(resolved.approvalId, mainSessionId)
      if (!pending) {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.question_expired'), replyOpts)
        return
      }
      if (pending.preview.kind !== 'question') {
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.item_is_approval'), replyOpts)
        return
      }

      const existingAnswers = { ...this.partialQuestionAnswers.get(resolved.approvalId) }
      const targetQuestion =
        pending.preview.questions.find((q) => !(q.question in existingAnswers)) ?? pending.preview.questions[0]
      let answerText = replyText
      if (/^\d+$/.test(replyText)) {
        const optionIdx = Number.parseInt(replyText, 10) - 1
        if (optionIdx >= 0 && optionIdx < targetQuestion.options.length) {
          answerText = targetQuestion.options[optionIdx].label
        }
      }
      existingAnswers[targetQuestion.question] = answerText

      const remaining = pending.preview.questions.filter((q) => !(q.question in existingAnswers))
      if (remaining.length > 0) {
        this.partialQuestionAnswers.set(resolved.approvalId, existingAnswers)
        const seq = this.assignApprovalSeq(message.chatId, resolved.approvalId)
        const answeredCount = pending.preview.questions.length - remaining.length
        const nextPrompt = sanitizeChannelOutputSilently(formatApprovalEntry(seq, pending, existingAnswers)).text
        await adapter.sendMessage(
          message.chatId,
          `${t('personal_assistant.channel.answer_recorded', {
            answered: answeredCount,
            total: pending.preview.questions.length,
            answer: answerText
          })}\n\n${nextPrompt}`,
          replyOpts
        )
        return
      }

      const dispatched = toolApprovalRegistry.dispatchWorkerQuestion(resolved.approvalId, {
        approved: true,
        updatedInput: { answers: existingAnswers }
      })
      if (!dispatched) {
        this.partialQuestionAnswers.delete(resolved.approvalId)
        await adapter.sendMessage(message.chatId, t('personal_assistant.channel.question_expired'), replyOpts)
        return
      }
      this.notifiedApprovalIds.delete(resolved.approvalId)
      this.partialQuestionAnswers.delete(resolved.approvalId)
      await adapter.sendMessage(
        message.chatId,
        pending.preview.questions.length > 1
          ? t('personal_assistant.channel.answered_all', { count: pending.preview.questions.length })
          : t('personal_assistant.channel.answered', { answer: answerText }),
        replyOpts
      )
    }
  }

  private isExplicitApprovalRef(chatId: string, mainSessionId: string, token: string): boolean {
    if (/^\d+$/.test(token)) return true
    const state = this.approvalSeqByChat.get(chatId)
    if (state?.seqById.has(token)) return true
    return this.currentGlobalApproval(token, mainSessionId) !== undefined
  }

  private resolveApprovalTarget(
    chatId: string,
    mainSessionId: string,
    ref?: string
  ): { kind: 'resolved'; approvalId: string } | { kind: 'missing' } | { kind: 'ambiguous' } {
    const state = this.approvalSeqByChat.get(chatId)
    if (ref !== undefined) {
      if (/^\d+$/.test(ref)) {
        const approvalId = state?.bySeq.get(Number.parseInt(ref, 10))
        if (!approvalId) return { kind: 'missing' }
        return { kind: 'resolved', approvalId }
      }
      return { kind: 'resolved', approvalId: ref }
    }

    const active = toolApprovalRegistry
      .listCoordinatorApprovalIds(mainSessionId)
      .filter((id) => Boolean(this.currentGlobalApproval(id, mainSessionId)))
    if (active.length === 1) return { kind: 'resolved', approvalId: active[0] }
    return active.length === 0 ? { kind: 'missing' } : { kind: 'ambiguous' }
  }

  private currentGlobalApproval(approvalId: string, mainSessionId: string): CoordinatorApprovalSnapshot | undefined {
    const pending = toolApprovalRegistry.peekCoordinatorApproval(approvalId)
    if (!pending || pending.ownerSessionId !== mainSessionId) return undefined
    if (pending.worker && !pending.worker.isCurrent()) return undefined
    return pending
  }

  private recordDenialRuleProposal(worker: NonNullable<CoordinatorApprovalSnapshot['worker']>, reason: string): void {
    try {
      const db = application.get('DbService').getDb()
      const work = assistantWorkService.byDeliveryTx(db, worker.deliveryId)
      if (!work?.workspaceId) return
      const isActiveProject = personalAssistantService
        .listProjects()
        .some((project) => project.workspaceId === work.workspaceId && project.state === 'active')
      if (!isActiveProject) return
      recordProjectRuleProposal({
        workspaceId: work.workspaceId,
        source: 'approval_denied',
        proposedRule: reason,
        ...(worker.source.workRef ? { workRef: worker.source.workRef } : {})
      })
    } catch (error) {
      logger.warn('Failed to record project rule proposal from channel approval denial', {
        deliveryId: worker.deliveryId,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private async persistChannelAttachment(
    filename: string,
    mediaType: string,
    base64: string,
    channelOwner: object
  ): Promise<{ part: FileUIPart; entryId: FileEntryId; release?: Disposable }> {
    const bytes = Buffer.from(base64, 'base64')
    const safeName = filename
      .replace(/[/\\:*?"<>|]/g, '_')
      .split('')
      .map((character) => (character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 ? '_' : character))
      .join('')
    const ext = path.extname(safeName).slice(1).toLowerCase() || undefined
    const name = path.basename(safeName, path.extname(safeName)) || 'attachment'
    const entry = await createPersonalAssistantChannelUpload({ data: bytes, name, ext }, channelOwner)
    const files = application.get('FileManager')
    const release = typeof files.retainTemporaryEntry === 'function' ? files.retainTemporaryEntry(entry.id) : undefined
    const part = withCherryMeta(
      {
        type: 'file',
        url: files.getUrl(entry.id),
        mediaType,
        filename: safeName
      },
      { fileEntryId: entry.id }
    )
    return { part, entryId: entry.id, release }
  }

  private async loadPublicationAttachments(
    attachments: AssistantEntry['attachments']
  ): Promise<Array<{ name: string; file?: FileAttachment }>> {
    if (attachments.length === 0) return []
    const files = application.getExisting('FileManager')
    const loaded: Array<{ name: string; file?: FileAttachment }> = []
    for (const attachment of attachments) {
      if (!files) {
        loaded.push({ name: attachment.name })
        continue
      }
      try {
        const physicalPath = files.getPhysicalPath(attachment.fileEntryId)
        const buffer = await readFile(physicalPath)
        loaded.push({
          name: attachment.name,
          file: {
            filename: attachment.name,
            media_type: attachment.mediaType,
            data: buffer.toString('base64'),
            size: buffer.length
          }
        })
      } catch {
        loaded.push({ name: attachment.name })
      }
    }
    return loaded
  }

  private getConnectedGlobalAdapters(agentId: string): ChannelAdapter[] {
    return (
      application
        .getExisting('ChannelManager')
        ?.getAgentAdapters(agentId)
        .filter((adapter) => adapter.connected) ?? []
    )
  }

  private getGlobalBindingSafe() {
    try {
      const db = application.getExisting('DbService')?.getDb()
      if (!db) return undefined
      return personalAssistantService.getGlobalBindingTx(db, 'empty')
    } catch {
      return undefined
    }
  }
}

export const paChannelBridge = new PaChannelBridge()

export function isGlobalPaChannelAgent(agentId: string): boolean {
  return paChannelBridge.isGlobalPaChannelAgent(agentId)
}
