import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { SystemMessage } from '@earendil-works/pi-ai'
import { getCurrentSystemMessage, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import {
  ToolResultEntry,
  UserEntry,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Storage
} from '@earendil-works/pi-durable'

import type { InputId, NativeInputId, Thread, ThreadId } from '@cherrystudio/agent-runtime'

import { conversationId } from './behavior/history'
import { ContentProjection, entryMessageId } from './content'
import { lookupSubmission, productInputId, submissionState } from './inputLookup'
import { nonterminalTaskStates } from './recovery'

export interface DurableReplyEvidence {
  readonly answerSourceId: string
  readonly offeredToolNames: readonly string[]
  readonly hasToolActivity: boolean
  readonly finalAnswerText: string
  readonly userTexts: readonly string[]
}

export interface ReadDurableReplyOptions {
  readonly offeredToolNamesOverride?: (entry: EntryRecord) => readonly string[] | undefined
}

function visibleAssistantText(message: Extract<NonNullable<EntryRecord['model']>[number], { role: 'assistant' }>): string {
  if (typeof message.content === 'string') return message.content
  return message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
}

async function readOfferedToolsAt(
  storage: Storage,
  id: ConversationId,
  answerId: EntryId
): Promise<readonly string[]> {
  const ctx = BACKGROUND_CONTEXT
  const head = await storage.findLatestHeadMarker(id, answerId, ctx)
  const range: EntryRecord[] = []
  let cursor: Cursor | undefined
  do {
    const page = await storage.scanEntries(
      {
        conversationId: id,
        ...(head !== undefined && { minEntryId: head.head }),
        maxEntryId: answerId,
        order: 'ascending'
      },
      256,
      cursor,
      ctx
    )
    range.push(...page.items)
    cursor = page.next
  } while (cursor)

  const edits = new Map<EntryId, NonNullable<EntryRecord['edits']>[number]>()
  for (const entry of range) {
    for (const edit of entry.edits ?? []) edits.set(edit.target, edit)
  }
  const active = head === undefined ? range : [head, ...range.filter((entry) => entry.head === undefined)]
  const systemMessages: SystemMessage[] = []
  for (const entry of active) {
    if (entry.id >= answerId) continue
    const edit = edits.get(entry.id)
    if (edit?.action === 'omit') continue
    const contributed = edit?.action === 'replace' ? edit.messages : entry.model
    for (const message of contributed ?? []) {
      if (message.role === 'system') systemMessages.push(message)
    }
  }
  const hasToolDelta = systemMessages.some((msg) => msg.toolsAdded !== undefined || msg.toolsRemoved !== undefined)
  if (hasToolDelta) return getCurrentTools(systemMessages).map((tool) => tool.name)
  const sources = getCurrentSystemMessage(systemMessages)?.contextSources?.tools
  return sources ? Object.keys(sources) : []
}

/** Reads the committed response to one product Run without opening a Harness. */
export async function readDurableReply(
  storage: Storage,
  thread: Thread,
  inputs: readonly { inputId: InputId; nativeInputId?: NativeInputId }[],
  options?: ReadDurableReplyOptions
) {
  const ctx = BACKGROUND_CONTEXT
  const records = []
  for (const input of inputs) {
    const result = await lookupSubmission(storage, thread, input.inputId, input.nativeInputId)
    const record = result?.record
    if (!record || (record.status !== 'done' && record.status !== 'unanswered')) return
    records.push(record)
  }
  const primary = records.find((record) => record.status === 'done') ?? records[0]
  if (!primary || records.some((record) => record.runId !== primary.runId || record.answer !== primary.answer)) return
  const id = conversationId(thread.id)
  const answer = primary.answer && (await storage.entry(id, primary.answer, ctx))?.entry
  if (primary.answer && (!answer || answer.conversationId !== id)) return
  const outcome = submissionState(thread, primary, answer || undefined)
  if (!outcome.outcome) return
  const anchors = new Set(records.flatMap((record) => (record.entry === undefined ? [] : [record.entry])))
  if (primary.status === 'done' && (!anchors.size || !answer)) return
  const content = ContentProjection.empty()
  let hasToolActivity = false
  const userTexts: string[] = []
  if (anchors.size) {
    const minEntryId = Math.min(...anchors) as EntryId
    let cursor: Cursor | undefined
    let nextInput = false
    do {
      const page = await storage.scanEntries(
        { conversationId: id, minEntryId, maxEntryId: primary.answer, order: 'ascending' },
        128,
        cursor,
        ctx
      )
      for (const entry of page.items) {
        if (entry.conversationId !== id) continue
        const entryRun =
          entry.data && typeof entry.data === 'object' && 'runId' in entry.data ? entry.data.runId : undefined
        if (
          ((entry.kind === 'cherry.user-input' || UserEntry.is(entry)) && !anchors.has(entry.id)) ||
          (entryRun !== undefined && primary.runId !== undefined && entryRun !== primary.runId)
        ) {
          if (primary.answer !== undefined) return
          nextInput = true
          break
        }
        if (ToolResultEntry.is(entry)) hasToolActivity = true
        for (const message of entry.model ?? []) {
          if (message.role === 'toolResult') hasToolActivity = true
          else if (
            message.role === 'assistant' &&
            Array.isArray(message.content) &&
            message.content.some((block) => block.type === 'toolCall')
          )
            hasToolActivity = true
          else if (message.role === 'user' && anchors.has(entry.id)) {
            const text =
              typeof message.content === 'string'
                ? message.content
                : message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
            if (text) userTexts.push(text)
          }
        }
        content.entry(entry)
      }
      cursor = page.next
    } while (cursor && !nextInput)
  }
  let replyEvidence: DurableReplyEvidence | undefined
  if (outcome.outcome === 'completed' && answer) {
    const answerModelIndex = answer.model?.findIndex((message) => message.role === 'assistant') ?? -1
    const answerMessage = answerModelIndex >= 0 ? answer.model?.[answerModelIndex] : undefined
    if (answerMessage?.role === 'assistant') {
      const offeredToolNames =
        options?.offeredToolNamesOverride?.(answer) ?? (await readOfferedToolsAt(storage, id, answer.id))
      replyEvidence = {
        answerSourceId: entryMessageId(answer, answerModelIndex),
        offeredToolNames,
        hasToolActivity,
        finalAnswerText: visibleAssistantText(answerMessage),
        userTexts
      }
    }
  }
  return {
    outcome,
    placedInputIds: records.flatMap((record, index) =>
      submissionState(thread, record, answer || undefined).facts.includes('placed') ? [inputs[index].inputId] : []
    ),
    ...(outcome.outcome === 'completed' && primary.answer !== undefined && { answerEntryId: String(primary.answer) }),
    ...(replyEvidence && { replyEvidence }),
    messages: content.seal().filter((message) => message.role === 'assistant')
  }
}

/** A pre-submit crash is recoverable only when every input can be ruled out on its idle root. */
export async function areDurableInputsAbsent(storage: Storage, threadId: ThreadId, inputs: ReadonlySet<string>) {
  const ctx = BACKGROUND_CONTEXT
  const id = conversationId(threadId)
  const thread = await storage.conversation(id, ctx)
  if (!thread || thread.owner || !inputs.size) return false
  for (const status of nonterminalTaskStates)
    if ((await storage.scanTasks({ conversationId: id, status }, 1, undefined, ctx)).items.length) return false
  let cursor: Cursor | undefined
  do {
    const page = await storage.scanSubmissions({ conversationId: id }, 128, cursor, ctx)
    for (const record of page.items) {
      if (record.status === 'queued' || record.status === 'placed') return false
      if (record.requestId) {
        if (inputs.has(record.requestId)) return false
        continue
      }
      if (record.type !== 'input') continue
      // Before native request keys, only a placed entry could identify its product input.
      const entry = record.entry && (await storage.entry(id, record.entry, ctx))?.entry
      const inputId = entry && entry.conversationId === id && productInputId(entry.data)
      if (!inputId || inputs.has(inputId)) return false
    }
    cursor = page.next
  } while (cursor)
  return true
}
