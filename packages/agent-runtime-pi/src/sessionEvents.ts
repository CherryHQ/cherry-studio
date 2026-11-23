import { getCurrentTools, type Message } from '@earendil-works/pi-ai'
import {
  type AgentSessionEvent,
  type SessionBeforeCompactEvent,
  buildSessionContext,
  type SessionEntry,
  type SessionManager
} from '@earendil-works/pi-coding-agent'

const TOOL_LOADOUT_STATE = 'cherry.tool-loadout'

export type CompactionReason = SessionBeforeCompactEvent['reason']
type AppendedEntry =
  | { readonly id: string; readonly type: Exclude<SessionEntry['type'], 'message'> }
  | {
      readonly id: string
      readonly type: 'message'
      readonly role: Extract<SessionEntry, { type: 'message' }>['message']['role']
    }

export type AgentRuntimeEvent =
  | { type: 'session-append'; entries: readonly AppendedEntry[] }
  | { type: 'input-placed'; inputId: string; entryId: string }
  | { type: 'compaction-start'; reason: CompactionReason }
  | { type: 'compaction-end'; reason: CompactionReason; error?: string; aborted?: boolean }
  | { type: 'turn-complete'; headEntryId: string | undefined }

/** Observes native entries; the session manager remains the only persistence writer. */
export class SessionEvents {
  private cursor: number
  private baseTools: Set<string> | undefined
  activatedTools: string[] = []
  summaryFailure: string | undefined

  constructor(
    private readonly manager: SessionManager,
    private readonly listener: (event: AgentRuntimeEvent) => void
  ) {
    this.cursor = manager.getEntryCount()

    const state = manager
      .getBranch()
      .findLast((entry) => entry.type === 'custom' && entry.customType === TOOL_LOADOUT_STATE)

    const data = state?.type === 'custom' ? state.data : undefined

    if (data && typeof data === 'object' && 'activated' in data && Array.isArray(data.activated)) {
      this.activatedTools = data.activated.filter((name): name is string => typeof name === 'string')
    }
  }

  setBaseTools(names: readonly string[]): void {
    this.baseTools = new Set(names)
  }

  handle(event: AgentSessionEvent): void {
    this.flush()

    switch (event.type) {
      case 'input_placed':
        this.listener({ type: 'input-placed', inputId: event.inputId, entryId: event.entryId })
        break
      case 'compaction_start':
        this.summaryFailure = undefined
        this.listener({ type: 'compaction-start', reason: event.reason })
        break
      case 'compaction_end': {
        const error = event.errorMessage ?? this.summaryFailure
        this.summaryFailure = undefined

        const ended: Extract<AgentRuntimeEvent, { type: 'compaction-end' }> = {
          type: 'compaction-end',
          reason: event.reason,
          aborted: event.aborted
        }

        if (error) ended.error = error
        this.listener(ended)
        break
      }

      case 'agent_settled':
        this.listener({
          type: 'turn-complete',
          headEntryId: this.manager.getLeafId() ?? undefined
        })
        break
    }
  }

  flush(): void {
    if (this.manager.getEntryCount() === this.cursor) return
    const start = this.cursor
    const entries = this.manager.getEntries().slice(start)

    for (const entry of entries) {
      if (entry.type === 'message' && entry.message.role === 'system') this.saveToolLoadout(entry.id)
    }
    this.cursor = this.manager.getEntryCount()
    const appended = this.cursor === start + entries.length ? entries : this.manager.getEntries().slice(start)
    this.listener({
      type: 'session-append',
      entries: appended.map(
        (entry): AppendedEntry =>
          entry.type === 'message'
            ? { id: entry.id, type: entry.type, role: entry.message.role }
            : { id: entry.id, type: entry.type }
      )
    })
  }

  private saveToolLoadout(entryId: string): void {
    if (!this.baseTools) return
    const { messages } = buildSessionContext(this.manager.getEntries(), entryId)

    const activated = getCurrentTools(messages as Message[])
      .map((tool) => tool.name)
      .filter((name) => !this.baseTools!.has(name))

    if (
      activated.length === this.activatedTools.length &&
      activated.every((name, i) => name === this.activatedTools[i])
    )
      return
    this.activatedTools = activated
    this.manager.appendCustomEntry(TOOL_LOADOUT_STATE, { activated })
  }
}
