import { SessionManager } from '@earendil-works/pi-coding-agent'

import { ENTRY_KINDS, projectGoalStatus, type ChildFacts } from '@cherrystudio/agent-behavior'
import { runtimeId, type ThreadId } from '@cherrystudio/agent-runtime'

import { historyOf, restoredRunUsage } from './behavior/history'

export async function readPiGoalStatus(file: string, thread: ThreadId) {
  const manager = SessionManager.openExisting(file, thread)
  const entries = manager.getBranch()
  const latest = entries.findLast((entry) => entry.type === 'custom' && entry.customType === ENTRY_KINDS.goal)
  if (!latest) return null

  const history = historyOf(entries, thread)
  const childIds = new Set(
    history.flatMap((entry) =>
      entry.kind === 'record' && entry.record.type === 'subagent-run' ? [entry.record.value.sessionId] : []
    )
  )
  const children = new Map<ThreadId, ChildFacts>()
  if (childIds.size) {
    const files = await SessionManager.list(manager.getCwd(), manager.getSessionDir())
    for (const id of childIds) {
      const matches = files.filter((child) => child.id === id && child.parentSessionPath === file)
      if (matches.length !== 1) continue
      const entries = SessionManager.openExisting(matches[0].path, id).getBranch()
      const last = entries.at(-1)
      if (last)
        children.set(id, {
          running: false,
          runUsage: restoredRunUsage(entries, id),
          lastItem: runtimeId(last.id)
        })
    }
  }
  return projectGoalStatus({ history, children })
}
