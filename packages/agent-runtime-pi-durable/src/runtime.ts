import { randomUUID } from 'node:crypto'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Op } from '@earendil-works/chord/delta'
import type { ImageContent, Message } from '@earendil-works/pi-ai'
import { estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate'
import { canSuggestPrompt } from '@earendil-works/pi-ai/utils/query-fork'
import {
  ConversationBusy,
  defineDoc,
  CompactionEntry,
  InboxDoc,
  LiveDoc,
  ProviderDoc,
  ToolTask,
  createRegistry,
  configure,
  type AgentChange,
  Harness,
  conversationViews,
  type ViewObserver,
  type Conversation,
  type ConversationCreateOptions,
  type ConversationId,
  type ConversationRecord,
  type Cursor,
  type ConversationView,
  type InboxState,
  type LiveState,
  type EntryId,
  type Extension,
  type HarnessOptions,
  type Storage,
  type SubmissionDraft,
  type SubmissionRecord,
  type ToolTaskInput,
  type Tx
} from '@earendil-works/pi-durable'

import {
  immutable,
  runtimeId,
  type AgentRuntime,
  type RuntimeCapabilities,
  type RuntimeMessage,
  leaseResource,
  resolvePlacement,
  type PlacementRequest,
  type BackendId,
  type InputId,
  type LookupInput,
  type InputState,
  type Observation,
  type OperationResult,
  type RuntimeError,
  type RuntimeCommandInvocation,
  type ThreadHandle,
  type ThreadInput,
  type InputDraft,
  type Thread,
  type ThreadId,
  type Subagent,
  type SubmitResult
} from '@cherrystudio/agent-runtime'

import { ENTRY_KINDS, type GoalNotice, type SubagentOrigin } from './behavior/core/facts'
import { goalCommandDescriptor } from './behavior/core/goal/goalCommand'
import { currentGoal } from './behavior/core/goal/goalHistory'
import type { CallRef } from './behavior/core/hostFacts'
import { createPiDurableBehavior } from './behavior/harness'
import { DurableFolds, HistoryFold, historyOf, pages, readLive } from './behavior/history'
import { meteredModels } from './behavior/models'
import { createBehavior } from './behavior/orchestration/handlers'
import type { HostPorts } from './behavior/ports/host'
import { requestMeterDoc, runLimitRefusalFor, type RunBudget } from './behavior/runBudget'
import { ContentProjection } from './content'
import { readContextUsage } from './contextUsage'
import {
  changeFollowups,
  followupEdit,
  followupSteerPlacement,
  readFollowups,
  type DurableFollowup,
  type DurableFollowupChange,
  type DurableFollowupEdit
} from './followups'
import { productInputId, readDurableInput, submissionState } from './inputLookup'
import { previewContentIndices, previewTextAppends } from './previewTextAppends'
import { DurableProjection, type DurableObservation } from './projection'
import {
  nonterminalTaskStates,
  readDurableWork,
  readPendingArchives,
  registerFollowupProjection,
  type DurableRecoveryWork
} from './recovery'
import { toolPreviewIndices, toolResultSlot } from './toolOutputOps'

function queuedInputId(view: ConversationView, record: SubmissionRecord): InputId | undefined {
  if (record.status !== 'queued') return undefined
  const inbox = view.docs['pi.inbox'] as InboxState | undefined
  const queued = inbox?.items.find((item) => item.id === record.id)
  return queued && queued.mode !== 'write' ? productInputId(queued.entry?.data) : undefined
}

function isCompletedDynamicTool(part: RuntimeMessage['parts'][number] | undefined): boolean {
  return (
    part?.type === 'dynamic-tool' &&
    part.state.startsWith('output-') &&
    (part.state !== 'output-available' || !part.preliminary)
  )
}

export interface PiDurableRuntimeOptions {
  readonly placement?: PlacementRequest
  readonly backendId: BackendId
  /** Returns exclusively owned storage; shutdown closes it together with its Harness. */
  readonly openStorage: () => Promise<Storage>
  readonly harness: HarnessOptions
  readonly behavior?: PiDurableRuntimeBehavior
  /** Synchronous placement notification before the scheduler can issue the next model request. */
  readonly onInputPlaced?: (inputId: InputId | undefined, thread: ThreadId, promotion?: { replyId?: string }) => void
  readonly onFollowupsChanged?: (thread: ThreadId, queue: readonly DurableFollowup[], paused: boolean) => void
  readonly onFollowupEdit?: (thread: ThreadId, inputId: InputId, edit: DurableFollowupEdit) => void
  readonly onError?: (error: unknown) => void
}
interface PiDurableRuntimeBehavior {
  readonly recovery?: DurableRecoveryWork
  readonly host: HostPorts
  configureChild(child: {
    thread: Thread
    parent: Thread
    modelKey: string
    fork: boolean
  }): AgentChange | Promise<AgentChange>
  readonly owns?: (thread: ThreadId) => boolean
  configureRoot?(thread: ThreadId): AgentChange | Promise<AgentChange>
}
const shellRuns = defineDoc({
  kind: 'cherry.shell-runs',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  checkpointWhen: () => false,
  initial: (): { batches: Record<string, { marker: EntryId; requestId: string; attempt: number }> } => ({ batches: {} })
})

export interface ShellTaskContinuationDraft {
  readonly submissionId: string
  readonly batchId: string
  readonly attempt: number
  readonly replyId: string
  readonly toolCallIds: readonly string[]
  readonly executionIds: readonly string[]
}

export type ShellTaskSubmitResult =
  | { readonly status: 'admitted'; readonly nativeSubmissionId: string }
  | { readonly status: 'in_flight'; readonly nativeSubmissionId: string }
  | { readonly status: 'already_accepted' }
  | { readonly status: 'busy' }
  | { readonly status: 'cancelled' }
  | { readonly status: 'rejected'; readonly code: string; readonly message: string }
  | { readonly status: 'ambiguous'; readonly message: string }

export type ShellTaskLookupResult =
  | { readonly status: 'not_found' }
  | { readonly status: 'in_flight'; readonly nativeSubmissionId?: string }
  | { readonly status: 'accepted' }
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed'; readonly reason: string }

export type PiDurableSessionOptions = ConversationCreateOptions
export interface PiDurableInputDraft extends InputDraft {
  readonly images?: readonly ImageContent[]
}
type PiDurableCompact = (
  instructions?: string
) => Promise<OperationResult<{ compacted: boolean; summary?: string; firstKeptMessageId?: string }>>
export interface PiDurableThreadHandle extends ThreadHandle {
  readonly compact?: PiDurableCompact
  readonly input: ThreadInput<PiDurableInputDraft> & Required<Pick<ThreadInput<PiDurableInputDraft>, 'steer'>>
  readonly durable: {
    submitTurn(draft: PiDurableInputDraft): Promise<SubmitResult>
    submitStagedFollowup(draft: PiDurableInputDraft): Promise<SubmitResult>
    submitShellTask(draft: ShellTaskContinuationDraft): Promise<ShellTaskSubmitResult>
    lookupShellTask(submissionId: string): Promise<ShellTaskLookupResult>
    followupsPaused(): boolean
    resumeFollowups(): Promise<boolean>
    followups(): readonly DurableFollowup[]
    changeFollowups(change: DurableFollowupChange): Promise<boolean>
    observe(
      sink: (batch: DurableObservation) => void | Promise<void>,
      knownSources?: readonly string[]
    ): Promise<OperationResult<Observation>>
    relation(): Promise<Subagent | undefined>
    openChild(
      toolCallId: string,
      signal?: AbortSignal
    ): Promise<
      OperationResult<{
        readonly relation: Subagent & { readonly child: Thread }
        readonly handle: PiDurableThreadHandle
      }>
    >
    predictPrompt(prompt: string, signal: AbortSignal): Promise<string>
    hasGoal(): Promise<boolean>
    runState(): Promise<'running' | 'idle' | 'completed' | 'error' | 'aborted'>
    providerSessionId(): Promise<string | undefined>
    behaviorToolCallId(call: CallRef): Promise<string | undefined>
    configure(change: AgentChange): Promise<void>
    /**
     * Seed product history once while the native conversation has no model history. Never starts a run or
     * displays a product message; declines once native model input, compaction or reference context exists.
     */
    seedReference(seedId: string, text: string): Promise<SeedReferenceResult>
    /** Admit model-only delta reference text at any point; idempotent per deltaId. */
    syncDelta(deltaId: string, text: string): Promise<void>
    compact: PiDurableCompact
    executeCommand(command: RuntimeCommandInvocation): Promise<GoalNotice>
    permissionModeChanged(): Promise<OperationResult<void>>
  }
  /** Committed conversation-owned history, including entries before reset/compaction. Does not resume work. */
  archive(): Promise<OperationResult<PiDurableArchive>>
}
interface PiDurableArchive {
  readonly through?: EntryId
  readonly responseIds?: Readonly<Record<string, string>>
  readonly legacy?: Readonly<Record<string, { readonly messageId: string; readonly parts: readonly number[] }>>
  readonly messages: readonly RuntimeMessage[]
  /** Proven committed-to-live identities within this observation source. */
  readonly aliases: Readonly<Record<string, string>>
}
export const piDurableRuntimeCapabilities: RuntimeCapabilities = {}

export interface PiDurableRuntime extends AgentRuntime<PiDurableSessionOptions, never, PiDurableThreadHandle> {
  readonly capabilities: RuntimeCapabilities
  readonly lookupInput: LookupInput
  /** Native transactions and commit observations share this owner's mutation line and require retained backend access. */
  readonly durable: Pick<Harness, 'commit' | 'observeCommits'>
  create(options: PiDurableSessionOptions): Promise<OperationResult<PiDurableThreadHandle>>
  open(ref: Thread): Promise<OperationResult<PiDurableThreadHandle>>
  resume(): Promise<OperationResult<void>>
  /**
   * Admit roots that resume scope dropped as unhosted after their product host returns: unhide their work and reload
   * the live tasks the scheduler skipped at open.
   */
  admitRoots?(threads: readonly ThreadId[]): Promise<OperationResult<void>>
  /** Whether resume scope dropped this root as unhosted and it is still hidden from the scheduler. */
  isExcluded?(thread: ThreadId): boolean
  /** Join admitted native work without closing the owner. Writes mode joins tasks and tracked operations without waiting for future input. */
  settled(mode?: 'writes'): Promise<void>
}
interface Entry {
  managedChild: boolean
  ref: Thread
  conversation: Conversation
  projection: DurableProjection
  followups(): readonly DurableFollowup[]
  followupsPaused(): boolean
  admission: Promise<void>
  contextEpoch: number
  referenceRepairState?: { dirty: boolean; contextWindow: number }
  contextRead?: Promise<void>
  contextDirty?: boolean
  handles: number
  /** Detaches the native view and drops this conversation's loaded history. */
  unload(): void
  unloaded?: boolean
  archive?:
    | { state: 'open'; through: EntryId; content: ContentProjection; responseIds: Map<string, string> }
    | { state: 'closed'; value: PiDurableArchive }
}
const context = BACKGROUND_CONTEXT
export type SeedReferenceResult = 'written' | 'already-present' | 'history-exists'

function seedIdOf(record: { readonly data?: unknown }): string | undefined {
  const data = record.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined
  const value = (data as { seedId?: unknown }).seedId
  return typeof value === 'string' ? value : undefined
}

const OVERSIZED_REFERENCE_TRIM_MARKER = '[Middle of oversized reference history omitted to fit model context window]'
const MAX_REPAIRED_REFERENCE_TOKENS = 16_000

function trimTextHeadTailToTokens(text: string, maxTokens: number, timestamp: number): string {
  const tokenCount = (content: string) => estimateMessageTokens({ role: 'user', content, timestamp })
  if (tokenCount(text) <= maxTokens) return text
  let lo = 0
  let hi = text.length
  let best = OVERSIZED_REFERENCE_TRIM_MARKER
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (mid === 0) {
      lo = 1
      continue
    }
    const headChars = Math.max(1, Math.floor(mid * 0.35))
    const tailChars = Math.max(1, mid - headChars)
    const candidate =
      mid >= text.length
        ? text
        : `${text.slice(0, headChars)}\n${OVERSIZED_REFERENCE_TRIM_MARKER}\n${text.slice(text.length - tailChars)}`
    if (tokenCount(candidate) <= maxTokens) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

function messagePlainText(messages: readonly Message[] | undefined): { text: string; timestamp: number } | undefined {
  if (!messages?.length) return undefined
  const first = messages[0]
  const timestamp = typeof first.timestamp === 'number' ? first.timestamp : Date.now()
  const parts: string[] = []
  for (const message of messages) {
    if (typeof message.content === 'string') {
      parts.push(message.content)
    } else if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block.type === 'text') parts.push(block.text)
      }
    }
  }
  return parts.length > 0 ? { text: parts.join('\n'), timestamp } : undefined
}

/**
 * Self-heal legacy oversized `cherry.reference-context` entries (#27052 / #30257) that exceed half
 * the active model window and block `/compact` from finding a cut point. Uses an append-only
 * `ContextEdit` replacement (head + tail, omitting the middle) only when over threshold so healthy
 * conversations keep their native prefix and KV cache untouched. Caches clean scans per entry so
 * healthy high-occupancy conversations do not repeatedly scan SQLite pages on every turn.
 */
async function repairOversizedReferenceContext(entry: Entry): Promise<boolean> {
  const usage = await entry.conversation.contextUsage(context)
  if (!usage || !Number.isFinite(usage.contextWindow) || usage.contextWindow <= 0) return false
  const repairThreshold = Math.floor(usage.contextWindow * 0.5)
  if (usage.tokens <= repairThreshold) return false
  if (
    entry.referenceRepairState &&
    !entry.referenceRepairState.dirty &&
    entry.referenceRepairState.contextWindow <= usage.contextWindow
  ) {
    return false
  }

  const targetTokens = Math.min(MAX_REPAIRED_REFERENCE_TOKENS, Math.max(2_000, Math.floor(usage.contextWindow * 0.2)))
  const winningEdits = new Map<EntryId, { action: 'omit' } | { action: 'replace'; messages: readonly Message[] }>()
  let activeMinId: EntryId | undefined
  let cursor: Cursor | undefined
  const toRepair: Array<{ id: EntryId; text: string; timestamp: number }> = []

  scan: do {
    const page = await entry.conversation.entries({ order: 'descending' }, 256, cursor, context)
    for (const record of page.items) {
      if (activeMinId !== undefined && record.id < activeMinId) break scan
      if (activeMinId === undefined && record.head !== undefined) activeMinId = record.head
      if (record.edits?.length) {
        for (const edit of record.edits) {
          if (!winningEdits.has(edit.target)) {
            winningEdits.set(
              edit.target,
              edit.action === 'omit' ? { action: 'omit' } : { action: 'replace', messages: edit.messages }
            )
          }
        }
      }
      if (record.kind !== 'cherry.reference-context') continue
      const override = winningEdits.get(record.id)
      if (override?.action === 'omit') continue
      const effectiveMessages = override ? override.messages : record.model
      if (!effectiveMessages?.length) continue
      const entryTokens = effectiveMessages.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
      if (entryTokens <= repairThreshold) continue
      const extracted = messagePlainText(effectiveMessages)
      if (extracted) toRepair.push({ id: record.id, ...extracted })
    }
    cursor = page.next
  } while (cursor)

  if (toRepair.length === 0) {
    entry.referenceRepairState = { dirty: false, contextWindow: usage.contextWindow }
    return false
  }
  for (const item of toRepair) {
    const trimmed = trimTextHeadTailToTokens(item.text, targetTokens, item.timestamp)
    await entry.conversation.submit(
      {
        type: 'write',
        requestId: `cherry.reference-context-trim:${item.id}:${targetTokens}`,
        entry: {
          kind: 'cherry.reference-context-repair',
          edits: [
            {
              target: item.id,
              action: 'replace',
              messages: [{ role: 'user', content: trimmed, timestamp: item.timestamp }]
            }
          ],
          data: { targetEntryId: item.id, originalChars: item.text.length, trimmedChars: trimmed.length }
        }
      },
      context
    )
  }
  entry.referenceRepairState = { dirty: false, contextWindow: usage.contextWindow }
  return true
}

/**
 * Map a native compaction's `head` (`firstKept` entry ID) back to the owning product user message ID
 * so cross-runtime handoff never discards unsummarized turns retained after the cut point.
 */
async function resolveFirstKeptMessageId(conversation: Conversation, firstKept: EntryId): Promise<string | undefined> {
  let cursor: Cursor | undefined
  do {
    const page = await conversation.entries({ maxEntryId: firstKept, order: 'descending' }, 64, cursor, context)
    for (const record of page.items) {
      if (record.kind === 'cherry.user-input') {
        const cherryInputId = (record.data as { cherryInputId?: unknown } | undefined)?.cherryInputId
        return typeof cherryInputId === 'string' && cherryInputId.trim().length > 0 ? cherryInputId : undefined
      }
      if (CompactionEntry.is(record)) return undefined
    }
    cursor = page.next
  } while (cursor)
  return undefined
}

/** The newest model-visible signal decides whether a seed is already present or must be refused. */
async function nativeSeedState(conversation: Conversation, seedId: string): Promise<SeedReferenceResult | 'empty'> {
  let cursor: Cursor | undefined
  do {
    const page = await conversation.entries({ order: 'descending' }, 256, cursor, context)
    for (const record of page.items) {
      if (record.kind === 'cherry.reference-context') {
        return seedIdOf(record) === seedId ? 'already-present' : 'history-exists'
      }
      if (
        CompactionEntry.is(record) ||
        record.kind === 'cherry.user-input' ||
        record.model?.some((message) => message.role === 'assistant' || message.role === 'user')
      ) {
        return 'history-exists'
      }
    }
    cursor = page.next
  } while (cursor)
  return 'empty'
}

async function readArchive(entry: Entry, entries: Conversation['entries']): Promise<PiDurableArchive> {
  const head = (await entries({ order: 'descending' }, 1, undefined, context)).items[0]
  if (!head) return { messages: [], aliases: {} }
  let archive = entry.archive?.state === 'open' ? entry.archive : undefined
  if (archive?.through !== head.id) {
    const previous = archive && archive.through < head.id ? archive : undefined
    const content = previous?.content.forkArchive() ?? ContentProjection.empty()
    const responseIds = new Map(previous?.responseIds)
    let cursor: Cursor | undefined
    do {
      const page = await entries(
        { ...(previous && { minEntryId: (previous.through + 1) as EntryId }), maxEntryId: head.id, order: 'ascending' },
        256,
        cursor,
        context
      )
      for (const record of page.items)
        if (record.conversationId === entry.conversation.id) content.entry(record, responseIds)
      cursor = page.next
    } while (cursor)
    archive = { state: 'open', through: head.id, content, responseIds }
  }
  const messages = archive.content.seal()
  if (entry.handles && (!entry.archive || (entry.archive.state === 'open' && entry.archive.through < head.id)))
    entry.archive = archive
  const aliases: Record<string, string> = {}
  const legacy: Record<string, { messageId: string; parts: number[] }> = {}
  for (const message of messages) {
    const preview = entry.projection.aliases[message.id]
    if (preview !== undefined) aliases[message.id] = preview
    const parts: number[] = []
    message.parts.forEach((part, index) => {
      if (part.type === 'dynamic-tool')
        legacy[`${message.id}:call:${part.toolCallId}`] = { messageId: message.id, parts: [index] }
      else parts.push(index)
    })
    legacy[message.id] = { messageId: message.id, parts }
  }
  return {
    through: archive.through,
    messages: messages.slice(),
    responseIds: Object.fromEntries(archive.responseIds),
    legacy,
    aliases
  }
}

const error = (operation: string, code: string, message?: string): RuntimeError => ({
  operation,
  code,
  message: message || `Pi Durable ${operation}: ${code}`
})
const rejected = (operation: string, code: string) => ({ status: 'rejected' as const, error: error(operation, code) })
const nativeId = (id: string): number | undefined =>
  /^(0|[1-9]\d*)$/.test(id) && Number.isSafeInteger(Number(id)) ? Number(id) : undefined

/**
 * Conversations dropped from resume work: the unhosted roots themselves and every conversation owned below them,
 * with `order` listing them parent-first so a child is always configured after the owner it hangs from.
 */
async function excludedConversations(
  storage: Storage,
  roots: ReadonlySet<ThreadId>
): Promise<{ ids: Set<ConversationId>; order: ConversationId[]; parentOf: Map<ConversationId, ConversationId> }> {
  const ids = new Set<ConversationId>()
  const order: ConversationId[] = []
  const queue: ConversationId[] = []
  const parentOf = new Map<ConversationId, ConversationId>()
  for (const root of roots) {
    const id = Number(root) as ConversationId
    if (ids.has(id)) continue
    ids.add(id)
    queue.push(id)
  }
  if (!ids.size) return { ids, order, parentOf }
  const owned: { id: ConversationId; owner: ConversationId }[] = []
  let cursor: Cursor | undefined
  do {
    const page = await storage.scanConversations({}, 128, cursor, BACKGROUND_CONTEXT)
    for (const conversation of page.items)
      if (conversation.owner) owned.push({ id: conversation.id, owner: conversation.owner.conversationId })
    cursor = page.next
  } while (cursor)
  const children = new Map<ConversationId, ConversationId[]>()
  for (const edge of owned) {
    const list = children.get(edge.owner)
    if (list) list.push(edge.id)
    else children.set(edge.owner, [edge.id])
  }
  while (queue.length) {
    const id = queue.shift()!
    order.push(id)
    for (const child of children.get(id) ?? [])
      if (!ids.has(child)) {
        ids.add(child)
        parentOf.set(child, id)
        queue.push(child)
      }
  }
  return { ids, order, parentOf }
}

/** Hide an excluded root's tasks and submissions from the native scheduler so opening the store never runs them. */
function hideExcludedWork(storage: Storage, excluded: ReadonlySet<ConversationId>): Partial<Storage> {
  const visible = (conversationId: ConversationId) => !excluded.has(conversationId)
  return {
    task: async (id, ctx) => {
      const record = await storage.task(id, ctx)
      return record && visible(record.conversationId) ? record : undefined
    },
    scanTasks: async (query, limit, cursor, ctx) => {
      const result = await storage.scanTasks(query, limit, cursor, ctx)
      const items = result.items.filter((record) => visible(record.conversationId))
      return items.length === result.items.length ? result : { ...result, items }
    },
    submission: async (id, ctx) => {
      const record = await storage.submission(id, ctx)
      return record && visible(record.conversationId) ? record : undefined
    },
    scanSubmissions: async (query, limit, cursor, ctx) => {
      const result = await storage.scanSubmissions(query, limit, cursor, ctx)
      const items = result.items.filter((record) => visible(record.conversationId))
      return items.length === result.items.length ? result : { ...result, items }
    },
    submissionByRequest: async (conversationId, requestId, ctx) =>
      excluded.has(conversationId) ? undefined : storage.submissionByRequest(conversationId, requestId, ctx)
  }
}

type DurableTaskRecord = Awaited<ReturnType<Storage['scanTasks']>>['items'][number]

/**
 * The record as `Scheduler.open` leaves it on a normal open: an `abandonOnRestart` record is abort-marked `restart`
 * instead of running again, and a surviving `running` record returns to pending with its restart counted.
 */
function reopenedRecord(record: DurableTaskRecord): DurableTaskRecord {
  const state = record.state as { status: string } & Record<string, unknown>
  if (record.abandonOnRestart === true && !record.abortRequested) {
    const { abortReason: _abortReason, restarts: _restarts, ...rest } = record
    return {
      ...rest,
      abortRequested: true,
      abortReason: 'restart',
      ...(state.status === 'running' ? { state: { ...state, status: 'pending' } } : {})
    } as unknown as DurableTaskRecord
  }
  if (state.status === 'running')
    return {
      ...record,
      state: { ...state, status: 'pending' },
      restarts: (record.restarts ?? 0) + 1
    } as unknown as DurableTaskRecord
  return record
}

export async function createPiDurableRuntime(
  options: PiDurableRuntimeOptions
): Promise<OperationResult<PiDurableRuntime>> {
  try {
    resolvePlacement(options.placement, 'in-process', ['in-process'])
  } catch {
    return { status: 'unsupported', error: error('initialize', 'unsupported-placement') }
  }
  const report = (cause: unknown) => {
    try {
      options.onError?.(cause)
    } catch {
      /* Diagnostics cannot affect durable work. */
    }
  }
  let stopRegistry: (() => void) | undefined
  let harnessOptions = options.harness
  const refFor = (id: number): Thread =>
    Object.freeze({ backendId: options.backendId, id: runtimeId<'thread'>(String(id)) })
  const folds = new DurableFolds()
  function bindBehavior(config: PiDurableRuntimeBehavior) {
    const { entries, ...handlers } = createBehavior(config.host)
    const nativeBehavior = createPiDurableBehavior({
      folds,
      handlers,
      configureChild: async (child, parent, origin) =>
        withBehavior(
          await config.configureChild({
            thread: refFor(Number(child)),
            parent: refFor(Number(parent)),
            modelKey: origin.modelKey,
            fork: origin.fork
          })
        ),
      configureRoot: config.configureRoot && (async (thread) => withBehavior(await config.configureRoot!(thread))),
      owns: config.owns,
      onError: report
    })
    return { ...nativeBehavior, entries }
  }
  const behavior = options.behavior && bindBehavior(options.behavior)
  if (behavior) {
    const models = options.harness.models
    harnessOptions = {
      ...options.harness,
      models: typeof models === 'function' ? () => meteredModels(models(), behavior) : meteredModels(models, behavior)
    }
  }
  function withBehavior(change: AgentChange): AgentChange {
    return Array.isArray(change.extensions) && behavior
      ? { ...change, extensions: [...change.extensions, behavior.extension] }
      : change
  }
  const live = new Map<number, Entry>()
  const pending = new Set<Promise<unknown>>()
  let storage: Storage | undefined
  let harness: Harness | undefined
  // Roots resume dropped for lacking a product host (and everything owned below them): hidden from the scheduler
  // until a product host admits them again.
  const excluded = new Set<ConversationId>()
  try {
    // Built-in tasks share module-local state with the scheduler that runs them.
    const registry = createRegistry()
    const syncRegistry = () => {
      const desired = new Map<string, Extension>()
      for (const extension of options.harness.registry.snapshot().installed()) desired.set(extension.name, extension)
      if (behavior) desired.set(behavior.extension.name, behavior.extension)
      const current = new Map(
        registry
          .snapshot()
          .installed()
          .map((extension) => [extension.name, extension] as const)
      )
      for (const [name, extension] of current) {
        if (!desired.has(name)) registry.uninstall(extension)
      }
      for (const [name, extension] of desired) {
        if (current.get(name) !== extension) registry.install(extension)
      }
    }
    syncRegistry()
    stopRegistry = options.harness.registry.subscribe(syncRegistry)
    storage = await options.openStorage()
    const owned = storage
    const work = behavior ? (options.behavior?.recovery ?? (await readDurableWork(owned))) : undefined
    // Resume excluded roots without a product host. The native scheduler scans the store on its own, so hide their
    // unfinished tasks and submissions (and every conversation owned below them) from this runtime's storage view:
    // excluded work must stay untouched until a product host claims it again.
    if (work?.unhostedRoots.size)
      for (const id of (await excludedConversations(owned, work.unhostedRoots)).ids) excluded.add(id)
    const hidden = excluded.size ? hideExcludedWork(owned, excluded) : undefined
    const finalArchive = new Proxy(owned, {
      get(target, key) {
        if (hidden && typeof key === 'string') {
          const override = Reflect.get(hidden, key)
          if (override !== undefined) return override
        }
        if (key === 'close')
          return async () => {
            try {
              while (pending.size) await Promise.allSettled([...pending])
              for (const entry of live.values()) {
                if (!entry.handles) continue
                const value = await readArchive(entry, (query, limit, cursor, ctx) =>
                  owned.scanEntries({ conversationId: entry.conversation.id, ...query }, limit, cursor, ctx)
                )
                if (entry.handles) entry.archive = { state: 'closed', value: immutable(value) }
              }
            } finally {
              await owned.close(context)
            }
          }
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
    harness = await Harness.open(finalArchive, { ...harnessOptions, registry }, context)
    if (behavior && work) await behavior.bind(harness, work)
  } catch (cause) {
    report(cause)
    stopRegistry?.()
    try {
      if (harness) await harness.close(context)
      else await storage?.close(context)
    } catch (cleanupError) {
      report(cleanupError)
    }
    const failure = error('initialize', 'native-error')
    const detail = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
    return {
      status: 'unknown',
      error: detail.trim() ? { ...failure, message: `${failure.message} — ${detail.trim()}` } : failure
    }
  }
  const committedStorage = storage
  const lease = leaseResource('in-process', {
    ownership: 'owned',
    resource: harness,
    close: () => harness.close(context)
  })
  const native = lease.resource
  const entries = new Map<number, Promise<OperationResult<Entry>>>()
  let closing = false
  const closingAccess = new AbortController()
  let shutdown: Promise<OperationResult<void>> | undefined
  // Commit listeners cannot call Session APIs; creation records are immutable.
  // Tracked reads finish before the owned storage closes.
  const relationRecords: Pick<Tx, 'scanEntries' | 'task'> = {
    scanEntries: (query, limit, cursor) => storage.scanEntries(query, limit, cursor, context),
    task: (id) => storage.task(id, context)
  }
  // A child's creation commit appends its only origin record, so the lookup stops there and is kept.
  const origins = new Map<ConversationId, SubagentOrigin | undefined>()
  async function originOf(tx: Pick<Tx, 'scanEntries'>, id: ConversationId): Promise<SubagentOrigin | undefined> {
    if (origins.has(id)) return origins.get(id)
    let origin: SubagentOrigin | undefined
    let cursor: Cursor | undefined
    do {
      const page = await tx.scanEntries({ conversationId: id, order: 'ascending' }, 16, cursor)
      const found = historyOf(page.items, [], id).find(
        (entry) => entry.kind === 'record' && entry.record.type === 'subagent-origin'
      )
      if (found?.kind === 'record' && found.record.type === 'subagent-origin') origin = found.record.value
      cursor = origin ? undefined : page.next
    } while (cursor)
    origins.set(id, origin)
    return origin
  }
  async function readRelation(
    tx: Pick<Tx, 'scanEntries' | 'task'>,
    record: ConversationRecord
  ): Promise<(Subagent & { child: Thread }) | undefined> {
    if (!record.owner) return
    const owner = record.owner
    const origin = behavior ? await originOf(tx, record.id) : undefined
    const taskId = origin ? nativeId(origin.parentToolCallId) : owner.taskId
    const task = taskId === undefined ? undefined : await tx.task(taskId as typeof owner.taskId)
    const input = task?.kind === ToolTask.definition.name ? (task.input as ToolTaskInput) : undefined
    const toolCallId = input?.kind === 'model' ? input.callId : input?.call.id
    const description = origin?.description
    return {
      id: runtimeId<'subagent'>(String(record.id)),
      parent: refFor(owner.conversationId),
      child: refFor(record.id),
      ...(toolCallId && { origin: { toolCallId, ...(description && { description }) } })
    }
  }
  const readChildren = async (tx: Tx, parent: ConversationId) => {
    const children = await pages((cursor) => tx.scanConversations({ ownerConversationId: parent }, 256, cursor))
    return (await Promise.all(children.map((child) => readRelation(tx, child)))).filter((child) => child !== undefined)
  }
  /** A released child that receives input is announced to its nearest loaded ancestor so hosts observe it again. */
  const announceResumed = async (id: number): Promise<void> => {
    const record = (conversationId: number) =>
      native.commit((tx) => tx.conversation(conversationId as ConversationId), context)
    const child = await record(id)
    for (let current = child; current?.owner; current = await record(current.owner.conversationId)) {
      const entry = live.get(current.owner.conversationId)
      if (!entry) continue
      const subagent = await readRelation(relationRecords, child!)
      if (subagent && live.get(current.owner.conversationId) === entry)
        entry.projection.feed.publish({ type: 'subagent.upsert', subagent })
      return
    }
  }
  const unsubscribe = native.observeCommits({
    advance(publication) {
      const changed = new Set<number>()
      for (const change of publication.changes) {
        if (change.type === 'entry' && (change.value.model || change.value.head || change.value.edits))
          changed.add(change.value.conversationId)
        if (
          (change.type === 'document' || change.type === 'document.copy') &&
          change.record.kind === 'pi.agent' &&
          change.conversationId !== undefined
        )
          changed.add(change.conversationId)
        if (change.type === 'submission' && change.value.type === 'input') {
          const record = change.value
          if (record.status === 'placed') {
            const placed = publication.changes.find((item) => item.type === 'entry' && item.value.id === record.entry)
            if (placed?.type === 'entry') {
              try {
                options.onInputPlaced?.(
                  productInputId(placed.value.data),
                  refFor(record.conversationId).id,
                  followupSteerPlacement(placed.value.data, record.runId)
                )
              } catch (cause) {
                report(cause)
              }
            }
          }
          if (record.status === 'placed' && !live.has(record.conversationId))
            void track(announceResumed(record.conversationId)).catch(report)
        }
        if (change.type === 'conversation' && change.value.owner) {
          const parent = change.value.owner.conversationId
          const entry = live.get(parent)
          if (entry)
            void track(
              readRelation(relationRecords, change.value).then((subagent) => {
                if (subagent && live.get(parent) === entry)
                  entry.projection.feed.publish({ type: 'subagent.upsert', subagent })
              })
            ).catch(report)
        }
      }
      for (const id of changed) {
        const entry = live.get(id)
        if (entry) {
          entry.contextEpoch++
          entry.projection.feed.publish({
            type: 'context.changed',
            result: { status: 'unknown', error: error('contextUsage', 'context-changed') }
          })
          refreshContext(entry)
        }
      }
    },
    end() {}
  }).detach
  const unsubscribeClose = native.subscribeClose(() => {
    if (!shutdown) closeAccesses('source-lost')
  })
  void native.closed.then(() => {
    folds.clear()
    unsubscribeClose()
    unsubscribe()
    closeAccesses(shutdown ? 'shutdown' : 'source-lost')
    live.clear()
    entries.clear()
  })

  function closeAccesses(reason: 'shutdown' | 'source-lost'): void {
    closing = true
    closingAccess.abort()
    for (const entry of live.values()) entry.projection.close(reason)
  }

  function track<T>(operation: Promise<T>): Promise<T> {
    pending.add(operation)
    void operation.then(
      () => pending.delete(operation),
      () => pending.delete(operation)
    )
    return operation
  }
  function refreshContext(entry: Entry): void {
    entry.contextDirty = true
    if (entry.contextRead || closing) return
    entry.contextRead = track(
      (async () => {
        while (entry.contextDirty && !closing) {
          entry.contextDirty = false
          const result = await readContextUsage(entry.conversation)
          if (!entry.contextDirty && !closing) entry.projection.feed.publish({ type: 'context.changed', result })
        }
      })()
        .catch((cause) => {
          report(cause)
          entry.projection.feed.publish({
            type: 'context.changed',
            result: { status: 'unknown', error: error('contextUsage', 'native-error') }
          })
        })
        .finally(() => {
          entry.contextRead = undefined
          if (entry.contextDirty && !closing) refreshContext(entry)
        })
    )
  }
  function load(conversation: Conversation): Promise<OperationResult<Entry>> {
    const existing = entries.get(conversation.id)
    if (existing) return existing
    const loading = (async (): Promise<OperationResult<Entry>> => {
      const projection = new DurableProjection(refFor(conversation.id), report)
      let managedChild = false
      let detach: (() => void) | undefined
      let detachCommits: (() => void) | undefined
      let followups: readonly DurableFollowup[] = []
      let followupsPaused = false
      try {
        const attached = await conversationViews(native).attach(
          conversation.id,
          { active: true },
          async (view, _release, committed) => {
            // Published history is a fold of the lineage, so no entry body or image is retained for it.
            const fold = new HistoryFold(conversation.id)
            let cursor: Cursor | undefined
            do {
              const page = await committed.scanEntries(
                { conversationId: conversation.id, order: 'ascending' },
                256,
                cursor,
                context
              )
              for (const entry of page.items) fold.addEntry(entry)
              cursor = page.next
            } while (cursor)
            managedChild = !!behavior && !!view.conversation.owner && fold.origins.length > 0
            // The projection reads the raw storage: the excluded set only hides work from the scheduler, never from
            // the observer that has to report a restored root's placed input as its own.
            for (const conversationId of [...fold.newestTasks.keys()])
              for (const task of await pages((next) =>
                committedStorage.scanTasks({ conversationId, kind: ToolTask.definition.name }, 256, next, context)
              ))
                fold.addTask(task)
            // ConversationView.docs never carries cherry.request-meter: seed it from committed storage
            // and track later revisions from raw publications for the live observer (#23227).
            const meterAddress = await committedStorage.findDocument(
              {
                scope: { kind: 'conversation', conversationId: conversation.id },
                kind: requestMeterDoc.definition.kind
              },
              'current',
              context
            )
            let meterValue = (meterAddress && (await committedStorage.document(meterAddress.id, 'current', context)))
              ?.value as RunBudget | undefined
            const activeInputIds = new Map<number, InputId>()
            function rememberInput(record: SubmissionRecord, inputId: InputId | undefined) {
              if (record.status === 'done' || record.status === 'unanswered') activeInputIds.delete(record.id)
              else if (inputId) activeInputIds.set(record.id, inputId)
            }
            function restoreEdit(source: { kind: string; data?: unknown } | undefined) {
              if (!options.onFollowupEdit || source?.kind !== 'cherry.user-input') return
              const id = productInputId(source.data)
              const edit = followupEdit(source.data)
              if (!id || edit.revision === 0) return
              try {
                options.onFollowupEdit(refFor(conversation.id).id, id, edit)
              } catch (cause) {
                report(cause)
              }
            }
            function publishFollowups(view: ConversationView) {
              const inbox = view.docs['pi.inbox'] as InboxState | undefined
              followups = readFollowups(inbox)
              followupsPaused = inbox?.followUpsPaused === true
              try {
                options.onFollowupsChanged?.(refFor(conversation.id).id, followups, followupsPaused)
              } catch (cause) {
                report(cause)
              }
            }
            const states: InputState[] = []
            const answers: { inputId: InputId; entryId: string }[] = []
            do {
              const page = await committedStorage.scanSubmissions(
                { conversationId: conversation.id },
                256,
                cursor,
                context
              )
              for (const record of page.items) {
                if (record.type !== 'input') continue
                const source =
                  record.entry === undefined ? undefined : (await committed.entry(record.entry, context))?.entry
                restoreEdit(source)
                const logicalId = productInputId(source?.data) ?? queuedInputId(view, record)
                rememberInput(record, logicalId)
                const answer =
                  record.status === 'done' ? (await committed.entry(record.answer, context))?.entry : undefined
                const state = submissionState(
                  refFor(conversation.id),
                  record,
                  answer,
                  logicalId,
                  runLimitRefusalFor(meterValue, record.runId)
                )
                states.push(state)
                if (logicalId && state.outcome === 'completed' && record.status === 'done')
                  answers.push({ inputId: logicalId, entryId: String(record.answer) })
              }
              cursor = page.next
            } while (cursor)
            publishFollowups(view)
            projection.update(view, { type: 'snapshot', inputs: states, answers }, fold)
            let currentView = view
            let publishedView = view
            let pendingPreview: { from: typeof view; ops: Op[] } | undefined
            detachCommits = native.observeCommits({
              advance(publication) {
                // The adopted view delivers deferred progress separately from its stored receipt.
                if (
                  publication.changes.length &&
                  publication.changes.every(
                    (change) =>
                      change.type === 'document' &&
                      change.kind === 'change' &&
                      change.conversationId === conversation.id &&
                      change.record.kind === 'pi.live' &&
                      (previewTextAppends(change.ops, 'live-document') !== undefined ||
                        previewContentIndices(
                          change.ops,
                          (publishedView.docs['pi.live'] as LiveState | undefined)?.generation?.message?.content
                            .length ?? 0,
                          'live-document'
                        ) !== undefined ||
                        toolPreviewIndices(change.ops, 'live-document') !== undefined)
                  )
                )
                  return
                const after = currentView
                if (
                  publication.changes.some(
                    (change) =>
                      change.type === 'document' &&
                      change.conversationId === conversation.id &&
                      change.record.kind === 'pi.inbox'
                  )
                ) {
                  publishFollowups(after)
                }
                for (const change of publication.changes)
                  if (
                    change.type === 'document' &&
                    change.kind === 'change' &&
                    change.conversationId === conversation.id &&
                    change.record.kind === requestMeterDoc.definition.kind
                  )
                    meterValue = change.value
                const changed: InputState[] = []
                const answers: { inputId: InputId; entryId: string }[] = []
                const records = publication.changes.flatMap((change) => (change.type === 'entry' ? [change.value] : []))
                for (const change of publication.changes) {
                  if (change.type === 'entry' && change.value.conversationId === conversation.id) {
                    fold.addEntry(change.value)
                    restoreEdit(change.value)
                  }
                  if (
                    change.type === 'task' &&
                    change.value.conversationId === conversation.id &&
                    change.value.kind === ToolTask.definition.name
                  )
                    fold.addTask(change.value)
                  if (
                    change.type !== 'submission' ||
                    change.value.type !== 'input' ||
                    change.value.conversationId !== conversation.id
                  )
                    continue
                  const record = change.value
                  const logicalId =
                    activeInputIds.get(record.id) ??
                    (record.entry === undefined
                      ? queuedInputId(after, record)
                      : productInputId(records.find((entry) => entry.id === record.entry)?.data))
                  rememberInput(record, logicalId)
                  const answer =
                    record.status === 'done'
                      ? (records.find((entry) => entry.id === record.answer) ??
                        after.entries.find((entry) => entry.id === record.answer))
                      : undefined
                  const state = submissionState(
                    refFor(conversation.id),
                    record,
                    answer,
                    logicalId,
                    runLimitRefusalFor(meterValue, record.runId)
                  )
                  changed.push(state)
                  if (logicalId && state.outcome === 'completed' && record.status === 'done')
                    answers.push({ inputId: logicalId, entryId: String(record.answer) })
                }
                const previous = publishedView
                publishedView = after
                const toolSlot =
                  pendingPreview?.from === previous
                    ? toolResultSlot(pendingPreview.ops, previous.entries.length)
                    : undefined
                if (
                  records.length === 1 &&
                  records[0].conversationId === conversation.id &&
                  toolSlot !== undefined &&
                  publication.changes.every(
                    (change) =>
                      change.type === 'entry' ||
                      (change.type === 'task' && change.value.id === records[0].byTaskId) ||
                      (change.type === 'document' &&
                        change.kind === 'change' &&
                        change.conversationId === conversation.id &&
                        change.record.kind === 'pi.live' &&
                        change.ops.length > 0 &&
                        change.ops.every((op) => Array.isArray(op[1]) && op[1][0] === 'tools'))
                  ) &&
                  projection.commitToolResult(previous, after, records[0], toolSlot)
                )
                  return
                projection.update(after, { type: 'commit', changes: changed, answers }, fold)
              },
              end() {}
            }).detach
            return {
              advance(call) {
                if (call.kind !== 'value') return
                const before = currentView
                currentView = call.value
                if (pendingPreview) {
                  pendingPreview.ops.push(...call.ops)
                  return
                }
                pendingPreview = { from: before, ops: [...call.ops] }
                // Stored commits publish before the deferred preview microtask.
                queueMicrotask(() => {
                  const pending = pendingPreview
                  pendingPreview = undefined
                  if (!pending || closing || publishedView === currentView) return
                  const from = publishedView
                  publishedView = currentView
                  if (pending.from === from) {
                    const live = currentView.docs['pi.live'] as LiveState | undefined
                    if (live?.run && live.generation) {
                      const { taskId } = live.run
                      const { attempt, message } = live.generation
                      const appends = previewTextAppends(pending.ops)
                      if (appends && projection.appendPreview(taskId, attempt, appends)) return
                      const length =
                        (from.docs['pi.live'] as LiveState | undefined)?.generation?.message?.content.length ?? 0
                      const indices = previewContentIndices(pending.ops, length)
                      if (indices && message) {
                        const blocks = [...indices].flatMap((index) => {
                          const part = message.content[index]
                          return part ? [{ index, part }] : []
                        })
                        if (blocks.length === indices.size && projection.updatePreviewParts(taskId, attempt, blocks))
                          return
                      }
                    }
                    const indices = toolPreviewIndices(pending.ops)
                    if (indices && from.entries === currentView.entries) {
                      const slots = [...indices].flatMap((index) => live?.tools?.[index] ?? [])
                      if (slots.length === indices.size && projection.previewTools(slots)) return
                    }
                  }
                  projection.update(currentView, undefined, fold)
                })
              },
              end(end) {
                if (end.kind === 'failed' && !closing) report(end.error)
              }
            } satisfies ViewObserver
          },
          context
        )
        detach = attached.detach
        const entry: Entry = {
          managedChild,
          ref: refFor(conversation.id),
          conversation,
          projection,
          followups: () => followups,
          followupsPaused: () => followupsPaused,
          admission: Promise.resolve(),
          contextEpoch: 0,
          handles: 0,
          unload: () => {
            entry.unloaded = true
            if (live.get(conversation.id) === entry) live.delete(conversation.id)
            if (entries.get(conversation.id) === loading) entries.delete(conversation.id)
            detachCommits?.()
            detach?.()
            projection.close()
          }
        }
        live.set(conversation.id, entry)
        refreshContext(entry)
        for (const subagent of await native.commit((tx) => readChildren(tx, conversation.id), context))
          entry.projection.feed.publish({ type: 'subagent.upsert', subagent })
        return { status: 'confirmed', value: entry }
      } catch (cause) {
        detachCommits?.()
        detach?.()
        if (live.get(conversation.id)?.projection === projection) live.delete(conversation.id)
        projection.close('source-lost')
        report(cause)
        return { status: 'unknown', error: error('open', 'native-error') }
      }
    })()
    entries.set(conversation.id, loading)
    void loading.then((result) => {
      if (result.status !== 'confirmed') entries.delete(conversation.id)
    })
    return loading
  }
  /** Loads the conversation and grants one handle; the last release unloads it again. */
  async function acquire(conversation: Conversation): Promise<OperationResult<PiDurableThreadHandle>> {
    for (;;) {
      const result = await load(conversation)
      if (result.status !== 'confirmed') return result
      if (!result.value.unloaded) return { status: 'confirmed', value: access(result.value) }
    }
  }
  function access(entry: Entry): PiDurableThreadHandle {
    entry.handles++
    let released = false
    const observations = new Set<Observation>()
    const unavailable = () => released || closing
    const goalCommand = async (args: string, requestId: string) => {
      if (!behavior) throw new Error('Durable goal command is unavailable')
      const notice = await behavior.withCall(entry.ref.id, (ports) =>
        behavior.entries.goalCommand(ports, entry.ref.id, args, requestId)
      )
      native.resume()
      return notice
    }
    const observeCaptured = async (subscribe: () => Observation): Promise<OperationResult<Observation>> => {
      if (unavailable()) return rejected('observe', 'closed')
      try {
        const observed = subscribe()
        const observation: Observation = {
          drain: () => observed.drain(),
          stop: async () => {
            observations.delete(observation)
            await observed.stop()
          }
        }
        observations.add(observation)
        return { status: 'confirmed', value: observation }
      } catch (cause) {
        report(cause)
        return { status: 'unknown', error: error('observe', 'source-lost') }
      }
    }
    function submit(
      input: PiDurableInputDraft,
      whenBusy: 'reject' | 'steer' | 'follow-up' | 'turn',
      project = false
    ): Promise<SubmitResult> {
      if (unavailable()) return Promise.resolve({ ...rejected('submit', 'closed'), inputId: input.inputId })
      const attempt = entry.admission.then(async (): Promise<SubmitResult> => {
        if (unavailable()) {
          return { ...rejected('submit', 'closed'), inputId: input.inputId }
        }
        try {
          if (behavior) {
            if (entry.managedChild) {
              const receipt = await behavior.withCall(
                entry.ref.id,
                (ports) =>
                  behavior.entries.messageSubagent(
                    ports,
                    entry.ref.id,
                    input.text,
                    input.inputId,
                    new AbortController().signal
                  ),
                { inputId: input.inputId }
              )
              if (receipt.status === 'refused') {
                return {
                  status: 'rejected',
                  inputId: input.inputId,
                  error: { operation: 'submit', code: 'behavior-refused', message: receipt.reason }
                }
              }
              const state = await readDurableInput(committedStorage, entry.ref, input.inputId).catch((cause) => {
                report(cause)
                return undefined
              })
              const facts = state?.facts ?? (['dispatch-started'] as const)
              if (!state?.nativeInput) entry.projection.input({ inputId: input.inputId, facts })
              return {
                status: 'acknowledged',
                inputId: input.inputId,
                facts,
                ...(state?.nativeInput && { nativeInput: state.nativeInput })
              }
            }
            if (!input.images?.length && /^\/goal(?:\s|$)/.test(input.text)) {
              await goalCommand(input.text.slice('/goal'.length).trim(), input.inputId)
              const state: InputState = { inputId: input.inputId, facts: ['locally-handled'], outcome: 'completed' }
              entry.projection.input(state)
              return { status: 'acknowledged', inputId: input.inputId, facts: state.facts }
            }
          }
          if (!entry.managedChild && whenBusy === 'turn') {
            await repairOversizedReferenceContext(entry).catch(report)
          }
          const draft: SubmissionDraft = {
            type: 'input',
            content: input.images?.length
              ? [...(input.text ? [{ type: 'text' as const, text: input.text }] : []), ...input.images]
              : input.text,
            requestId: input.inputId,
            whenBusy: whenBusy === 'follow-up' || whenBusy === 'turn' ? 'followUp' : whenBusy,
            ...(whenBusy === 'turn' && { whenIdle: 'start' }),
            entry: { kind: 'cherry.user-input', data: { cherryInputId: input.inputId } }
          }
          const submission = project
            ? await native.commit(async (tx) => {
                const id = await entry.conversation.admit(tx, draft)
                await registerFollowupProjection(tx, { threadId: entry.ref.id, inputId: input.inputId })
                return id
              }, context)
            : await entry.conversation.submit(draft, context)
          const id = typeof submission === 'number' ? submission : submission.id
          let state: InputState = {
            inputId: input.inputId,
            nativeInput: { session: entry.ref, id: runtimeId(String(id)) },
            facts: ['accepted']
          }
          try {
            const record =
              typeof submission === 'number'
                ? await committedStorage.submission(submission, context)
                : await submission.status(context)
            if (!record) throw new Error('Durable submission is missing after admission')
            state = submissionState(entry.ref, record, undefined, input.inputId)
          } catch (cause) {
            report(cause)
            const known = entry.projection.feed.snapshot.inputs.find((value) => value.nativeInput?.id === String(id))
            state = { ...state, ...known, inputId: input.inputId }
            entry.projection.input(state)
          }
          return {
            status: 'acknowledged',
            inputId: input.inputId,
            nativeInput: state.nativeInput,
            facts: state.facts
          }
        } catch (cause) {
          if (!closing) report(cause)
          return {
            status: cause instanceof ConversationBusy ? 'rejected' : 'unknown',
            inputId: input.inputId,
            error: error('submit', closing ? 'closed' : cause instanceof ConversationBusy ? 'busy' : 'native-error')
          }
        }
      })
      const completed = attempt.then((result) => {
        if (result.status === 'unknown') entry.projection.input({ inputId: input.inputId, facts: ['dispatch-started'] })
        if (result.status === 'acknowledged' && result.facts.includes('locally-handled'))
          entry.projection.completeLocalInput(input.inputId)
        return result
      })
      entry.admission = completed.then(() => {})
      return track(completed)
    }
    async function shellStatus(submissionId: string): Promise<ShellTaskLookupResult> {
      const id = entry.conversation.id
      const runs = await native.snapshot(shellRuns, id, context)
      const requestId = runs?.batches[submissionId]?.requestId
      if (!requestId) return { status: 'not_found' }
      const record = await committedStorage.submissionByRequest(id, requestId, context)
      if (record?.type !== 'continue') return { status: 'failed', reason: 'missing_continuation' }
      if (record.status === 'placed') return { status: 'in_flight', nativeSubmissionId: String(record.id) }
      if (record.status === 'unanswered')
        return record.reason === 'aborted' ? { status: 'cancelled' } : { status: 'failed', reason: record.reason }
      const answer = (await committedStorage.entry(id, record.answer, context))?.entry
      const assistant = answer?.model?.find((message) => message.role === 'assistant')
      if (assistant?.role !== 'assistant') return { status: 'failed', reason: 'missing_answer' }
      if (assistant.stopReason === 'aborted') return { status: 'cancelled' }
      return ['stop', 'length', 'toolUse'].includes(assistant.stopReason)
        ? { status: 'accepted' }
        : { status: 'failed', reason: assistant.stopReason }
    }

    async function compact(instructions?: string): ReturnType<PiDurableThreadHandle['durable']['compact']> {
      if (unavailable()) return rejected('compact', 'closed')
      try {
        const repaired = await repairOversizedReferenceContext(entry).catch((cause) => {
          report(cause)
          return false
        })
        const task = await entry.conversation.compact(instructions, context)
        const result = await native.waitForTask(task, context)
        const outcome = result.state.outcome
        if (outcome.status === 'aborted') return rejected('compact', 'cancelled')
        if (outcome.status !== 'completed') {
          return { status: 'rejected', error: error('compact', 'native-error', outcome.error?.message) }
        }
        let entryId = outcome.result.entryId
        if (outcome.result.submissionId) {
          const submission = await native.submission(outcome.result.submissionId, context)
          const placed = await submission?.wait(context)
          if (placed?.status !== 'done') return rejected('compact', 'summary-not-placed')
          entryId = placed.entry
        }
        const stored =
          entryId === undefined
            ? undefined
            : await committedStorage.entry(entry.conversation.id, entryId, context).catch(report)
        const compactionRecord = stored && CompactionEntry.is(stored.entry) ? stored.entry : undefined
        const message = compactionRecord?.model?.[0]
        const text = message?.role === 'user' && Array.isArray(message.content) ? message.content[0] : undefined
        const summary =
          text?.type === 'text'
            ? /^The conversation history before this point was compacted into the following summary:\n\n<summary>\n([\s\S]*)\n<\/summary>$/.exec(
                text.text
              )?.[1]
            : undefined
        const firstKeptMessageId =
          summary && compactionRecord?.head !== undefined
            ? await resolveFirstKeptMessageId(entry.conversation, compactionRecord.head).catch(() => undefined)
            : undefined
        return {
          status: 'confirmed',
          value: {
            compacted: entryId !== undefined || repaired,
            ...(summary && { summary }),
            ...(firstKeptMessageId && { firstKeptMessageId })
          }
        }
      } catch (cause) {
        report(cause)
        return {
          status: 'unknown',
          error: error('compact', 'native-error', cause instanceof Error ? cause.message : undefined)
        }
      }
    }
    return {
      thread: entry.ref,
      ...(!entry.managedChild && { compact }),
      async contextUsage() {
        if (unavailable()) return rejected('contextUsage', 'released')
        try {
          const epoch = entry.contextEpoch
          const result = await track(readContextUsage(entry.conversation))
          if (epoch !== entry.contextEpoch)
            return { status: 'unknown', error: error('contextUsage', 'context-changed') }
          if (unavailable()) return rejected('contextUsage', 'released')
          entry.projection.feed.publish({ type: 'context.changed', result })
          return result
        } catch (cause) {
          report(cause)
          return { status: 'unknown', error: error('contextUsage', 'native-error') }
        }
      },
      durable: {
        submitTurn: (draft) => submit(draft, 'turn'),
        submitStagedFollowup: (draft) => submit(draft, 'follow-up', true),
        async lookupShellTask(submissionId) {
          if (unavailable()) return { status: 'failed', reason: 'closed' }
          return track(shellStatus(submissionId))
        },
        submitShellTask(draft) {
          if (unavailable())
            return Promise.resolve({ status: 'rejected', code: 'closed', message: 'Durable access is closed' })
          const attempt = entry.admission.then(async (): Promise<ShellTaskSubmitResult> => {
            if (unavailable()) return { status: 'rejected', code: 'closed', message: 'Durable access is closed' }
            if (entry.managedChild)
              return { status: 'rejected', code: 'child-thread', message: 'Child threads cannot accept root wakes' }
            try {
              const status = await shellStatus(draft.submissionId)
              if (status.status === 'accepted') return { status: 'already_accepted' }
              if (status.status === 'cancelled') return status
              if (status.status === 'in_flight' && status.nativeSubmissionId)
                return { status: 'in_flight', nativeSubmissionId: status.nativeSubmissionId }
              const id = entry.conversation.id
              return await native.commit(async (tx): Promise<ShellTaskSubmitResult> => {
                const live = await tx.doc(LiveDoc, id)
                const inbox = await tx.doc(InboxDoc, id)
                if (live.run || (inbox.items.some((item) => item.mode !== 'write') && !inbox.followUpsPaused))
                  return { status: 'busy' }
                const runs = await tx.doc(shellRuns, id)
                const previous = runs.batches[draft.submissionId]
                if (previous && previous.attempt >= draft.attempt)
                  return { status: 'rejected', code: 'stale', message: 'Shell attempt already settled' }
                const requestId = previous ? `${draft.submissionId}:continue:${draft.attempt}` : draft.submissionId
                // Admit before the first table write. A failed commit leaves neither a marker nor a run.
                const submission = await entry.conversation.admit(tx, { type: 'continue', requestId })
                const marker =
                  previous?.marker ??
                  (
                    await tx.appendEntry(id, {
                      kind: ENTRY_KINDS.shellTaskNotification,
                      data: {
                        submissionId: draft.submissionId,
                        batchId: draft.batchId,
                        replyId: draft.replyId,
                        toolCallIds: [...draft.toolCallIds],
                        executionIds: [...draft.executionIds]
                      }
                    })
                  ).id
                const run = (await tx.doc(LiveDoc, id)).run
                if (!run?.inputs.includes(submission)) throw new Error('Missing shell continuation run')
                run.first = marker
                run.notification = marker
                runs.batches[draft.submissionId] = { marker, requestId, attempt: draft.attempt }
                return { status: 'admitted', nativeSubmissionId: String(submission) }
              }, context)
            } catch (cause) {
              if (cause instanceof ConversationBusy) return { status: 'busy' }
              if (!closing) report(cause)
              return {
                status: 'ambiguous',
                message: cause instanceof Error ? cause.message : String(cause)
              }
            }
          })
          entry.admission = attempt.then(() => {})
          return track(attempt)
        },
        followups: entry.followups,
        followupsPaused: entry.followupsPaused,
        resumeFollowups: () =>
          unavailable() ? Promise.resolve(false) : track(entry.conversation.resumeFollowUps(context)),
        changeFollowups: (change) =>
          unavailable() ? Promise.resolve(false) : track(changeFollowups(entry.conversation, change, context)),
        observe: (sink, knownSources) => observeCaptured(() => entry.projection.observe(sink, knownSources)),
        relation: () =>
          track(
            native.commit(async (tx) => {
              const record = await tx.conversation(entry.conversation.id)
              return record && readRelation(tx, record)
            }, context)
          ),
        async openChild(toolCallId, signal) {
          if (unavailable() || signal?.aborted) return rejected('open-child', 'closed')
          const found = await new Promise<OperationResult<Subagent & { child: Thread }>>((resolve) => {
            let checked = false
            const finish = (result: OperationResult<Subagent & { child: Thread }>) => {
              observations.delete(waiting)
              closingAccess.signal.removeEventListener('abort', close)
              signal?.removeEventListener('abort', close)
              void observed.stop()
              resolve(result)
            }
            const close = () => finish(rejected('open-child', 'closed'))
            const waiting: Observation = { drain: () => observed.drain(), stop: async () => close() }
            const observed = entry.projection.feed.observe(async (event) => {
              if (unavailable() || event.type === 'closed') return close()
              let completed: boolean
              if (event.type === 'message.tool-output') {
                if (event.tool.toolCallId !== toolCallId) return
                if (!isCompletedDynamicTool(event.tool)) return
                completed = true
              } else if (event.type === 'message.parts') {
                const call = event.changes.findLast(
                  (edit) =>
                    edit.type === 'put' && edit.value.type === 'dynamic-tool' && edit.value.toolCallId === toolCallId
                )
                if (call?.type !== 'put' || call.value.type !== 'dynamic-tool') return
                completed = isCompletedDynamicTool(call.value)
                if (checked && !completed) return
              } else {
                if (event.type !== 'snapshot' && event.type !== 'subagent.upsert' && event.type !== 'message.reconcile')
                  return
                const snapshot = event.type === 'snapshot' ? event : entry.projection.feed.snapshot
                const call = snapshot.messages
                  .flatMap((message) => message.parts)
                  .find((part) => part.type === 'dynamic-tool' && part.toolCallId === toolCallId)
                const related = snapshot.subagents?.some((child) => child.origin?.toolCallId === toolCallId)
                if (!call && !related) return finish(rejected('open-child', 'unknown-call'))
                completed = isCompletedDynamicTool(call)
                if (checked && !related && !completed) return
              }
              checked = true
              try {
                const matches = (
                  await track(native.commit((tx) => readChildren(tx, entry.conversation.id), context))
                ).filter((child) => child.origin?.toolCallId === toolCallId)
                if (unavailable()) return close()
                if (matches.length > 1) return finish(rejected('open-child', 'ambiguous-origin'))
                if (matches[0]) return finish({ status: 'confirmed', value: matches[0] })
                if (completed) finish(rejected('open-child', 'child-unavailable'))
              } catch (cause) {
                report(cause)
                finish({ status: 'unknown', error: error('open-child', 'native-error') })
              }
            })
            observations.add(waiting)
            closingAccess.signal.addEventListener('abort', close, { once: true })
            signal?.addEventListener('abort', close, { once: true })
          })
          if (found.status !== 'confirmed') return found
          const opened = await runtime.open(found.value.child)
          if (opened.status !== 'confirmed') return opened
          if (unavailable() || signal?.aborted) {
            await opened.value.release()
            return rejected('open-child', 'closed')
          }
          return { status: 'confirmed', value: { relation: found.value, handle: opened.value } }
        },
        async predictPrompt(prompt, signal) {
          if (unavailable() || signal.aborted) return ''
          const fork = await entry.conversation.createQueryFork(context)
          if (!canSuggestPrompt(fork.messages) || unavailable() || signal.aborted) return ''
          const { message, calledTool } = await fork.query(prompt, AbortSignal.any([signal, closingAccess.signal]))
          if (calledTool || signal.aborted || unavailable() || message?.stopReason !== 'stop') return ''
          return message.content.find((part) => part.type === 'text')?.text ?? ''
        },
        providerSessionId: async () => (await native.snapshot(ProviderDoc, entry.conversation.id, context))?.sessionId,
        hasGoal: () =>
          native.commit(async (tx) => {
            const fold = await folds.advance(tx, entry.conversation.id)
            return currentGoal(fold.history) !== undefined
          }, context),
        runState: () =>
          native.commit(async (tx) => {
            const fold = await folds.advance(tx, entry.conversation.id)
            const live = await readLive(fold, (token, id) => tx.doc(token, id))
            return live.idle ? (live.runEnd?.outcome ?? 'idle') : 'running'
          }, context),
        async behaviorToolCallId(call) {
          if (unavailable() || call.thread !== entry.ref.id || nativeId(call.key) === undefined) return undefined
          const task = await native.getTask(Number(call.key) as never, context)
          if (task?.kind !== ToolTask.definition.name || task.conversationId !== entry.conversation.id) return undefined
          const input = task.input as ToolTaskInput
          // A nested (codemode) call is shown, and approved, under its own `parent/key` call ID.
          return input.kind === 'model' ? input.callId : input.call.id
        },
        async configure(change) {
          if (unavailable()) throw new Error('Durable access is closed')
          await native.commit((tx) => configure(tx, entry.conversation.id, withBehavior(change)), context)
        },
        async seedReference(seedId, text) {
          if (unavailable()) throw new Error('Durable access is closed')
          const state = await nativeSeedState(entry.conversation, seedId)
          if (state !== 'empty') return state
          await entry.conversation.submit(
            {
              type: 'write',
              requestId: seedId,
              entry: {
                kind: 'cherry.reference-context',
                model: [{ role: 'user', content: text, timestamp: Date.now() }],
                data: { seedId }
              }
            },
            context
          )
          entry.referenceRepairState = { dirty: true, contextWindow: 0 }
          return 'written'
        },
        async syncDelta(deltaId, text) {
          if (unavailable()) throw new Error('Durable access is closed')
          await entry.conversation.submit(
            {
              type: 'write',
              requestId: deltaId,
              entry: {
                kind: 'cherry.reference-context',
                model: [{ role: 'user', content: text, timestamp: Date.now() }],
                data: { deltaId }
              }
            },
            context
          )
          entry.referenceRepairState = { dirty: true, contextWindow: 0 }
        },
        compact,
        executeCommand({ name, args, inputId }) {
          const work = entry.admission.then(() => {
            if (name !== goalCommandDescriptor.name || unavailable() || entry.managedChild)
              throw new Error('Durable command is unavailable')
            return goalCommand(args, inputId)
          })
          entry.admission = work.then(() => {}, report)
          return track(work)
        },
        async permissionModeChanged() {
          if (unavailable()) return rejected('permission-mode-changed', 'closed')
          if (behavior)
            await behavior.withCall(entry.ref.id, (ports) =>
              behavior.entries.permissionModeChanged(ports, entry.ref.id)
            )
          return { status: 'confirmed', value: undefined }
        }
      },
      archive() {
        if (!released && entry.archive?.state === 'closed')
          return Promise.resolve({ status: 'confirmed', value: entry.archive.value })
        if (unavailable()) return Promise.resolve(rejected('archive', 'closed'))
        return track(
          readArchive(entry, entry.conversation.entries.bind(entry.conversation)).then(
            (value) => ({ status: 'confirmed' as const, value }),
            (cause) => {
              report(cause)
              return { status: 'unknown' as const, error: error('archive', 'native-error') }
            }
          )
        )
      },
      input: entry.managedChild
        ? { steer: { whenIdle: 'may-start', submit: (draft) => submit(draft, 'steer') } }
        : {
            submit: (draft) => submit(draft, 'reject'),
            steer: { whenIdle: 'may-start', submit: (draft) => submit(draft, 'steer') },
            followUp: { persistence: 'durable', submit: (draft) => submit(draft, 'follow-up') }
          },
      observe: (sink) => observeCaptured(() => entry.projection.feed.observe(sink)),
      interrupt() {
        if (unavailable()) return Promise.resolve(rejected('interrupt', 'closed'))
        return track(
          (behavior
            ? behavior.withCall(entry.ref.id, async (ports) => {
                const facts = await ports.ledger.read(entry.ref.id)
                if (facts.lineage.kind === 'subagent')
                  await behavior.entries.stopSubagent(ports, entry.ref.id, randomUUID())
                else await behavior.entries.userStop(ports, entry.ref.id, randomUUID())
              })
            : entry.conversation.abort(context)
          ).then(
            () => ({ status: 'confirmed' as const, value: undefined }),
            (cause) => {
              report(cause)
              return { status: 'unknown' as const, error: error('interrupt', 'native-error') }
            }
          )
        )
      },
      async release() {
        if (released) return
        released = true
        await Promise.all([...observations].map((observation) => observation.stop()))
        if (--entry.handles === 0) {
          entry.archive = undefined
          if (!closing) entry.unload()
        }
      }
    }
  }
  const runtime: PiDurableRuntime = {
    capabilities: piDurableRuntimeCapabilities,
    durable: native,
    async lookupInput(thread, inputId, legacyId) {
      if (closing || thread.backendId !== options.backendId || nativeId(thread.id) === undefined) return undefined
      return track(readDurableInput(committedStorage, thread, inputId, legacyId))
    },
    create(config) {
      if (closing) return Promise.resolve(rejected('create', 'closed'))
      return track(
        (async () => {
          try {
            const conversation = await native.createConversation(
              { ...config, agent: config.agent && withBehavior(config.agent) },
              context
            )
            await behavior?.open(refFor(conversation.id).id)
            const result = await acquire(conversation)
            if (closing && result.status === 'confirmed') await result.value.release()
            return closing ? rejected('create', 'closed') : result
          } catch (cause) {
            report(cause)
            return { status: 'unknown' as const, error: error('create', 'native-error') }
          }
        })()
      )
    },
    open(ref) {
      if (closing) return Promise.resolve(rejected('open', 'closed'))
      const id = nativeId(ref.id)
      if (ref.backendId !== options.backendId || id === undefined) return Promise.resolve(rejected('open', 'not-found'))
      return track(
        (async () => {
          try {
            const conversation = await native.conversation(id as ConversationId, context)
            if (!conversation) return rejected('open', 'not-found')
            const result = await acquire(conversation)
            if (closing && result.status === 'confirmed') await result.value.release()
            return closing ? rejected('open', 'closed') : result
          } catch (cause) {
            report(cause)
            return { status: 'unknown' as const, error: error('open', 'native-error') }
          }
        })()
      )
    },
    async resume() {
      if (closing) return rejected('resume', 'closed')
      try {
        native.resume()
        return { status: 'confirmed', value: undefined }
      } catch (cause) {
        report(cause)
        return { status: 'unknown', error: error('resume', 'native-error') }
      }
    },
    isExcluded(thread) {
      return excluded.has(Number(thread) as ConversationId)
    },
    async admitRoots(threads) {
      if (closing) return rejected('admit', 'closed')
      const roots = new Set<ThreadId>()
      for (const thread of threads) if (excluded.has(Number(thread) as ConversationId)) roots.add(thread)
      if (!roots.size) return { status: 'confirmed', value: undefined }
      const { ids: admitted, order, parentOf } = await excludedConversations(committedStorage, roots)
      // The lifecycle reads the admitted conversations' own work through the harness, so they are visible again while
      // it runs. A failure below puts them back: the next attempt finds the same hidden state and can retry.
      for (const id of admitted) excluded.delete(id)
      try {
        const scanAdmitted = async () => {
          const records: DurableTaskRecord[] = []
          for (const status of nonterminalTaskStates) {
            let cursor: Cursor | undefined
            do {
              const page = await committedStorage.scanTasks({ status }, 128, cursor, context)
              for (const record of page.items) if (admitted.has(record.conversationId)) records.push(record)
              cursor = page.next
            } while (cursor)
          }
          return records
        }
        const liveRecords = await scanAdmitted()
        // The restart boundary is drawn before the reopen: only work that existed when the root was admitted gets
        // `Scheduler.open`'s restart treatment, never jobs the reopened lifecycle creates now.
        const preexisting = new Set<DurableTaskRecord['id']>()
        for (const record of liveRecords) preexisting.add(record.id)
        if (behavior) {
          // Reconcile the recovery inventory: conversations of the admitted closure with unfinished work (nonterminal
          // tasks or submissions) and the owners on their way to the root. A finished child whose product archive has
          // not drained is part of that inventory as well — cold recovery configures every `archives` id — but its
          // stale model binding must not strand otherwise recoverable work.
          const withWork = new Set<ConversationId>()
          for (const record of liveRecords) withWork.add(record.conversationId)
          for (const status of ['queued', 'placed'] as const) {
            let cursor: Cursor | undefined
            do {
              const page = await committedStorage.scanSubmissions({ status }, 128, cursor, context)
              for (const record of page.items)
                if (admitted.has(record.conversationId)) withWork.add(record.conversationId)
              cursor = page.next
            } while (cursor)
          }
          for (const root of roots) withWork.add(Number(root) as ConversationId)
          const ancestorsOf = (ids: Iterable<ConversationId>) => {
            const set = new Set<ConversationId>()
            for (const id of ids)
              for (
                let at: ConversationId | undefined = id;
                at !== undefined && admitted.has(at) && !set.has(at);
                at = parentOf.get(at)
              )
                set.add(at)
            return set
          }
          const required = ancestorsOf(withWork)
          const archived = ancestorsOf(
            [...(await readPendingArchives(committedStorage))].filter((id) => admitted.has(id))
          )
          const optional = new Set([...archived].filter((id) => !required.has(id)))
          const toThread = (id: ConversationId) => runtimeId<'thread'>(String(id))
          // Reconcile the admitted roots the way recovery does before any of their native work runs: configure and
          // `lifecycle.onOpen(thread, { reopened: true })`, parent first so a child's owner is registered before it.
          await behavior.reopen(
            order.filter((id) => required.has(id)).map(toThread),
            order.filter((id) => optional.has(id)).map(toThread)
          )
        }
        // The scheduler scanned the store at open while these records were hidden from its view. Open the records that
        // survived the restart boundary with the semantics `Scheduler.open` gives a live record: a surviving `running`
        // task returns to pending with its restart counted, and an `abandonOnRestart` task is abort-marked `restart`.
        const records = (await scanAdmitted()).filter((record) => preexisting.has(record.id))
        if (records.length)
          await native.commit(async (tx) => {
            // `setTask` is the write the scheduler's own commit listener expects for a task it has not tracked yet, but it
            // is not part of the public `Tx` surface.
            const writer = tx as unknown as { setTask(record: DurableTaskRecord): void }
            for (const record of records) writer.setTask(reopenedRecord(record))
          }, context)
        native.resume()
        return { status: 'confirmed', value: undefined }
      } catch (cause) {
        for (const id of admitted) excluded.add(id)
        report(cause)
        return { status: 'unknown', error: error('admit', 'native-error') }
      }
    },
    async settled(mode) {
      try {
        while (!closing) {
          const work = await native.inspect(context)
          const tasks = work.tasks.map((task) => native.waitForTask(task.record.id, context))
          // A failed run can leave submissions queued until the next user input.
          const submissions = mode === 'writes' ? [] : work.submissions
          if (!tasks.length && !submissions.length) {
            if (!pending.size) return
            await Promise.all([...pending])
            continue
          }
          await Promise.all([
            ...tasks,
            ...submissions.map(async (record) => (await native.submission(record.id, context))?.wait(context))
          ])
        }
      } catch (cause) {
        if (!closing) throw cause
      }
      const result = await shutdown
      if (result?.status !== 'confirmed') throw new Error('Pi Durable shutdown did not confirm quiescence')
    },
    shutdown() {
      closing = true
      closingAccess.abort()
      shutdown ??= (async () => {
        let failed: unknown
        const runStep = async (step: () => unknown) => {
          try {
            await step()
          } catch (cause) {
            if (failed === undefined) failed = cause
            report(cause)
          }
        }
        await runStep(() => behavior?.close())
        await Promise.allSettled([...pending])
        await runStep(lease.release)
        await runStep(() => stopRegistry?.())
        await Promise.allSettled([...pending])
        for (const entry of live.values()) await runStep(() => entry.projection.close())
        await runStep(() => unsubscribe())
        if (failed !== undefined) {
          return { status: 'unknown' as const, error: error('shutdown', 'native-error') }
        }
        return { status: 'confirmed' as const, value: undefined }
      })()
      return shutdown
    }
  }
  return { status: 'confirmed', value: runtime }
}
