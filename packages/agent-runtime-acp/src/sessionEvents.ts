import {
  type ContentBlock,
  type Plan,
  type PlanUpdateContent,
  type SessionUpdate,
  type SubagentUpdate,
  type ToolCallUpdate,
  type UsageUpdate
} from '@agentclientprotocol/sdk'

import type { RuntimeCommand, RuntimeCommandCatalog } from '@cherrystudio/agent-runtime'

import type { AcpSession } from './client'
import { updateAcpCompactionSummary } from './compactionSummary'
import type { AcpSessionControls } from './configuration'
import type { AcpBackgroundTask, AcpHarnessAdapter, AcpNativeTurn } from './harness'
import type { AcpSessionConfiguration, AcpThreadHandle } from './types'

export const acpCommandCatalog = { liveCatalog: 'push' } as const satisfies RuntimeCommandCatalog

type ToolPatch = {
  [K in Exclude<keyof ToolCallUpdate, 'toolCallId'>]?: NonNullable<ToolCallUpdate[K]>
}

export interface AcpSessionEvents {
  opened(session: AcpThreadHandle, configuration: AcpSessionConfiguration): void
  nativeTurn?(event: AcpNativeTurn): boolean
  backgroundTasks?(tasks: readonly AcpBackgroundTask[]): void
  content(kind: 'text' | 'reasoning', block: ContentBlock, messageId?: string): void
  tool(id: string, patch: ToolPatch): void
  plan(entries: Plan['entries']): void
  planUpdate?(plan: PlanUpdateContent): void
  planRemoved?(planId: string): void
  subagent?(update: SubagentUpdate, parentSessionId: string): void
  subagentUpdate?(sessionId: string, update: SessionUpdate): void
  sessionMessage?(
    update: Extract<SessionUpdate, { sessionUpdate: 'session_message' | 'session_message_chunk' }>,
    sessionId: string
  ): void
  title(title: string): void
  sessionInfo?(info: { title?: string | null; updatedAt?: string | null }): void
  notice(notice: { title: string; description?: string; severity: 'info' | 'warning' | 'error' }): void
  usage(usage: UsageUpdate): void
  commands(commands: RuntimeCommand[]): void
  options(options: AcpSessionConfiguration['configOptions'], modes?: AcpSessionConfiguration['modes']): void
  compaction(
    event:
      | { type: 'compaction-start' }
      | { type: 'compaction-complete'; compacted?: true; summary?: string }
      | { type: 'compaction-error'; error: string }
  ): void
}

export function acpSetupUpdate(update: SessionUpdate, harness?: AcpHarnessAdapter) {
  switch (update.sessionUpdate) {
    case 'available_commands_update':
    case 'config_option_update':
    case 'usage_update':
    case 'session_info_update':
    case 'notice':
    case 'current_mode_update':
    case 'subagent_update':
      return true
    default:
      return (
        update.sessionUpdate === 'agent_message_chunk' &&
        update.content.type === 'text' &&
        harness?.setupUpdate === update.sessionUpdate
      )
  }
}

export function bindSessionEvents(
  session: Pick<AcpSession, 'id' | 'bindHarness'>,
  controls: AcpSessionControls,
  sink: AcpSessionEvents,
  prompting: () => boolean
) {
  const harness = session.bindHarness(() => controls.model.activeModel?.id)
  let events: AcpSessionEvents | undefined = sink
  let ready = false

  function publishOptions() {
    events?.options(controls.extraOptions, controls.snapshot.modes)
  }
  const compact = harness?.compact
  const postSettleConfig = harness?.postSettleContinuation === true ? {} : harness?.postSettleContinuation || undefined
  const usageQuietMs = postSettleConfig?.usageQuietMs ?? 1500
  const idleQuietMs = postSettleConfig?.idleQuietMs ?? 5000
  const compactions = new Map<string, boolean>()
  const summaries = new Map<string, string>()
  const trackedTools = new Set<string>()
  const syntheticTools = new Set<string>()
  let activeCompactions = 0
  let compacted = false
  let completedSummary: string | undefined
  let compacting: PromiseWithResolvers<void> | undefined
  let standalone: { id?: string; completed?: boolean; summary?: string } | undefined
  let syntheticNativeId: string | undefined
  let syntheticSeq = 0
  let syntheticTimer: ReturnType<typeof setTimeout> | undefined
  let pendingPermissions = 0
  let native:
    | {
        start: Extract<AcpNativeTurn, { state: 'started' }>
        observing: boolean
        updates: { update: SessionUpdate; sessionId: string }[]
        done: PromiseWithResolvers<void>
        finished?: Extract<AcpNativeTurn, { state: 'finished' }>
      }
    | undefined

  function clearSyntheticTimer() {
    if (syntheticTimer !== undefined) {
      clearTimeout(syntheticTimer)
      syntheticTimer = undefined
    }
  }

  function clearSyntheticState() {
    clearSyntheticTimer()
    syntheticTools.clear()
    syntheticNativeId = undefined
  }

  function armSyntheticTimer(delayMs: number) {
    clearSyntheticTimer()
    if (!syntheticNativeId || native?.start.id !== syntheticNativeId || !native.observing) return
    if (syntheticTools.size > 0 || pendingPermissions > 0) return
    syntheticTimer = setTimeout(() => {
      syntheticTimer = undefined
      if (syntheticNativeId && syntheticTools.size === 0 && pendingPermissions === 0) {
        finishSyntheticNativeTurn()
      }
    }, delayMs)
    syntheticTimer.unref?.()
  }

  function finishSyntheticNativeTurn(extra?: { cancelled?: true; error?: string }) {
    const id = syntheticNativeId
    if (!id) return
    clearSyntheticState()
    acceptNativeTurn({ state: 'finished', sessionId: session.id, id, ...extra })
  }

  function isPostSettleStartUpdate(update: SessionUpdate): boolean {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        return update.content.type !== 'text' || update.content.text.trim().length > 0
      case 'agent_thought_chunk':
      case 'plan':
      case 'plan_update':
      case 'plan_removed':
        return true
      case 'tool_call':
        return !trackedTools.has(update.toolCallId)
      default:
        return false
    }
  }

  function isSyntheticObserving(): boolean {
    return syntheticNativeId !== undefined && native?.start.id === syntheticNativeId && native.observing
  }

  function drainNativeTurn() {
    if (!ready || !native || prompting() || compacting || controls.busy || native.observing) return
    const turn = native
    if (events && !events.nativeTurn?.(turn.start)) {
      if (turn.start.id === syntheticNativeId) clearSyntheticState()
      turn.done.resolve()
      native = undefined
      return
    }
    turn.observing = true
    for (const item of turn.updates) receive(item.update, item.sessionId)
    turn.updates.length = 0
    if (turn.finished) acceptNativeTurn(turn.finished)
  }

  function acceptNativeTurn(event: AcpNativeTurn) {
    if (event.state === 'started') {
      if (native) return
      native = { start: event, observing: false, updates: [], done: Promise.withResolvers<void>() }
      drainNativeTurn()
    } else {
      const targetId =
        event.id === '*' && syntheticNativeId !== undefined && native?.start.id === syntheticNativeId
          ? syntheticNativeId
          : event.id
      if (native?.start.id === targetId) {
        const resolved = targetId === event.id ? event : { ...event, id: targetId }
        if (targetId === syntheticNativeId) clearSyntheticState()
        if (native.observing) {
          native.done.resolve()
          native = undefined
          events?.nativeTurn?.(resolved)
        } else native.finished ??= resolved
      }
    }
  }

  function finish() {
    if (activeCompactions) {
      for (const [id, active] of compactions) if (active) compactions.set(id, false)
      activeCompactions = 0
      events?.compaction({
        type: 'compaction-complete',
        ...(compacted ? { compacted: true, ...(completedSummary && { summary: completedSummary }) } : {})
      })
    }
    compacted = false
    completedSummary = undefined
    summaries.clear()
  }

  function receive(update: SessionUpdate, sessionId = session.id, replayed = false) {
    if (native && !native.observing && !acpSetupUpdate(update)) {
      if (!events) return
      // Bound the overlap while the preceding prompt waits for its RPC response.
      if (native.updates.length === 256) {
        native.finished = {
          state: 'finished',
          sessionId: session.id,
          id: native.start.id,
          error: 'ACP native turn exceeded the pending update limit'
        }
      }
      if (!native.finished) native.updates.push({ update, sessionId })
      return
    }
    if (sessionId !== session.id) {
      if (update.sessionUpdate === 'subagent_update') {
        events?.subagent?.(replayed ? { ...update, state: undefined, capabilities: undefined } : update, sessionId)
        return
      }
      if (replayed) return
      if (update.sessionUpdate === 'session_message' || update.sessionUpdate === 'session_message_chunk') {
        events?.sessionMessage?.(update, sessionId)
        return
      }
      harness?.observeChildUpdate?.(update, sessionId)
      events?.subagentUpdate?.(sessionId, update)
      return
    }
    harness?.observeUpdate?.(update)
    if (
      !replayed &&
      events &&
      ready &&
      !prompting() &&
      !compacting &&
      !controls.busy &&
      !native &&
      postSettleConfig &&
      isPostSettleStartUpdate(update)
    ) {
      if (
        update.sessionUpdate === 'agent_message_chunk' &&
        update.content.type === 'text' &&
        harness?.consumeAssistantText?.(update.content.text)
      ) {
        return
      }
      const id = `post-settle:${session.id}:${++syntheticSeq}`
      syntheticNativeId = id
      acceptNativeTurn({ state: 'started', sessionId: session.id, id })
    }
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        if (update.content.type === 'text' && harness?.consumeAssistantText?.(update.content.text)) return
        if (prompting() || native?.observing) {
          events?.content('text', update.content, update.messageId ?? undefined)
          if (isSyntheticObserving()) armSyntheticTimer(idleQuietMs)
        }
        return
      case 'agent_thought_chunk':
        if (prompting() || native?.observing) {
          events?.content('reasoning', update.content, update.messageId ?? undefined)
          if (isSyntheticObserving()) armSyntheticTimer(idleQuietMs)
        }
        return
      case 'plan':
        if (prompting() || native?.observing) {
          events?.plan(update.entries)
          if (isSyntheticObserving()) armSyntheticTimer(idleQuietMs)
        }
        return
      case 'plan_update':
        if (prompting() || native?.observing) {
          events?.planUpdate?.(update.plan)
          if (isSyntheticObserving()) armSyntheticTimer(idleQuietMs)
        }
        return
      case 'plan_removed':
        if (prompting() || native?.observing) {
          events?.planRemoved?.(update.planId)
          if (isSyntheticObserving()) armSyntheticTimer(idleQuietMs)
        }
        return
      case 'tool_call':
      case 'tool_call_update': {
        const activeTurn = prompting() || !!native?.observing
        if (!activeTurn && !(update.sessionUpdate === 'tool_call_update' && trackedTools.has(update.toolCallId))) {
          return
        }
        const { title, name, kind, status, content, locations, rawInput, rawOutput, _meta } = update
        const patch: ToolPatch = {
          ...(title != null && { title }),
          ...(name != null && { name }),
          ...(kind != null && { kind }),
          ...(status != null && { status }),
          ...(content != null && { content }),
          ...(locations != null && { locations }),
          ...(rawInput != null && { rawInput }),
          ...(rawOutput != null && { rawOutput })
        }
        const hasTimelineFields = Object.keys(patch).length > 0
        if (_meta != null) patch._meta = _meta
        if (update.sessionUpdate === 'tool_call' || hasTimelineFields) {
          if (status === 'completed' || status === 'failed') trackedTools.delete(update.toolCallId)
          else if (activeTurn) trackedTools.add(update.toolCallId)
          events?.tool(update.toolCallId, patch)
        }
        if (isSyntheticObserving()) {
          if (status === 'completed' || status === 'failed') syntheticTools.delete(update.toolCallId)
          else syntheticTools.add(update.toolCallId)
          if (syntheticTools.size === 0) armSyntheticTimer(idleQuietMs)
          else clearSyntheticTimer()
        }
        return
      }
      case 'compaction_update': {
        const { compactionId, status, error } = update
        if (standalone) {
          if (compactions.has(compactionId)) return
          standalone.id ??= compactionId
          if (standalone.id === compactionId && !standalone.completed) {
            standalone.summary = updateAcpCompactionSummary(standalone.summary, update)
            if (status === 'completed') standalone.completed = true
            else if (status === 'failed' || status === 'cancelled') compactions.set(compactionId, false)
          }
          return
        }
        if (compactions.get(compactionId) === false) return
        const summary = updateAcpCompactionSummary(summaries.get(compactionId), update)
        if (status === 'in_progress') {
          if (summary) summaries.set(compactionId, summary)
          else summaries.delete(compactionId)
          if (compactions.has(compactionId)) return
          compactions.set(compactionId, true)
          if (++activeCompactions === 1) events?.compaction({ type: 'compaction-start' })
        } else if (status === 'completed' || status === 'failed' || status === 'cancelled') {
          const active = compactions.get(compactionId)
          compactions.set(compactionId, false)
          summaries.delete(compactionId)
          if (status === 'completed') {
            compacted = true
            completedSummary = summary ?? completedSummary
          }
          if (active) --activeCompactions
          if (activeCompactions) return
          if (compacted)
            events?.compaction({
              type: 'compaction-complete',
              compacted: true,
              ...(completedSummary && { summary: completedSummary })
            })
          else if (status === 'failed' && error) events?.compaction({ type: 'compaction-error', error })
          else if (active) events?.compaction({ type: 'compaction-complete' })
          compacted = false
          completedSummary = undefined
        }
        return
      }
      case 'session_info_update':
        if (update.title !== undefined || update.updatedAt !== undefined) {
          events?.sessionInfo?.({
            ...(update.title !== undefined && { title: update.title }),
            ...(update.updatedAt !== undefined && { updatedAt: update.updatedAt })
          })
        }
        if (update.title?.trim()) events?.title(update.title)
        return
      case 'notice':
        if (update.title.trim())
          events?.notice({
            title: update.title,
            description: update.description ?? undefined,
            severity: update.severity === 'warning' || update.severity === 'error' ? update.severity : 'info'
          })
        return
      case 'usage_update':
        if (!compacting) {
          events?.usage(update)
          if (isSyntheticObserving() && syntheticTools.size === 0 && pendingPermissions === 0) {
            armSyntheticTimer(usageQuietMs)
          }
        }
        return
      case 'available_commands_update':
        events?.commands(
          update.availableCommands.map((command) => ({
            name: command.name,
            description: command.description,
            argumentHint: command.input?.hint ?? '',
            ...harness?.describeCommand?.(command)
          }))
        )
        return
      case 'config_option_update':
        if (controls.acceptOptions(update.configOptions)) publishOptions()
        return
      case 'current_mode_update':
        if (controls.acceptMode(update.currentModeId)) publishOptions()
        return
      case 'compaction_summary_chunk':
        if (standalone && !compactions.has(update.compactionId)) {
          standalone.id ??= update.compactionId
          if (standalone.id === update.compactionId && !standalone.completed)
            standalone.summary = updateAcpCompactionSummary(standalone.summary, update)
        } else if (!compacting && compactions.get(update.compactionId) !== false) {
          const summary = updateAcpCompactionSummary(summaries.get(update.compactionId), update)
          if (summary) summaries.set(update.compactionId, summary)
          if (!compactions.has(update.compactionId)) {
            compactions.set(update.compactionId, true)
            if (++activeCompactions === 1) events?.compaction({ type: 'compaction-start' })
          }
        }
        return
      case 'subagent_update':
        events?.subagent?.(replayed ? { ...update, state: undefined, capabilities: undefined } : update, sessionId)
        return
      case 'session_message':
      case 'session_message_chunk':
        if (!replayed) events?.sessionMessage?.(update, sessionId)
        return
      case 'user_message_chunk':
        return
      default:
        update satisfies never
    }
  }

  return {
    receive,
    finish,
    acceptNativeTurn,
    acceptBackgroundTasks(tasks: readonly AcpBackgroundTask[]) {
      events?.backgroundTasks?.(tasks)
    },
    setPermissionPending(delta: 1 | -1) {
      pendingPermissions = Math.max(0, pendingPermissions + delta)
      if (pendingPermissions > 0) clearSyntheticTimer()
      else if (isSyntheticObserving() && syntheticTools.size === 0) armSyntheticTimer(idleQuietMs)
    },
    get isSyntheticNativeTurn() {
      return syntheticNativeId !== undefined && native?.start.id === syntheticNativeId
    },
    get canYieldSyntheticNativeTurn() {
      return (
        syntheticNativeId !== undefined &&
        native?.start.id === syntheticNativeId &&
        syntheticTools.size === 0 &&
        pendingPermissions === 0
      )
    },
    finishSyntheticNativeTurn,
    publishOptions,
    ready() {
      ready = true
      drainNativeTurn()
    },
    drainNativeTurn,
    get awaitingNativeTurn() {
      return native !== undefined && !native.observing
    },
    get busy() {
      return !!compacting || (ready && native !== undefined)
    },
    releaseObserver() {
      events = undefined
      if (syntheticNativeId !== undefined && native?.start.id === syntheticNativeId) {
        native.done.resolve()
        native = undefined
      }
      clearSyntheticState()
      pendingPermissions = 0
      if (native) native.updates.length = 0
    },
    get work() {
      return compacting?.promise ?? native?.done.promise
    },
    close() {
      harness?.close?.()
      trackedTools.clear()
      clearSyntheticState()
      pendingPermissions = 0
      native?.done.resolve()
      native = undefined
      compacting?.resolve()
      compacting = undefined
      standalone = undefined
      finish()
      compactions.clear()
    },
    harness,
    compact:
      compact &&
      (async () => {
        if (prompting() || compacting || native || controls.busy)
          return {
            status: 'rejected' as const,
            error: { operation: 'compact', code: 'busy', message: 'ACP session is busy' }
          }
        const work = (compacting = Promise.withResolvers<void>())
        const receipt: NonNullable<typeof standalone> = (standalone = {})
        try {
          const result = await compact()
          if (
            result.status === 'confirmed' &&
            result.value?.compacted !== false &&
            receipt.completed &&
            receipt.summary
          )
            return { ...result, value: { ...result.value, summary: result.value?.summary ?? receipt.summary } }
          return result
        } finally {
          if (receipt.id) compactions.set(receipt.id, false)
          standalone = undefined
          work.resolve()
          compacting = undefined
          drainNativeTurn()
        }
      })
  }
}
