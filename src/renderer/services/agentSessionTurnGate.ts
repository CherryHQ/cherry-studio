import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

export type SessionTurnMeta = Pick<AgentSessionEntity, 'name' | 'workspace' | 'environment'>

export interface RegisteredSessionTurnTarget {
  readonly sessionId: string
  readonly getSessionMeta: () => SessionTurnMeta
  readonly isActive: () => boolean
  readonly isEligible: () => boolean
  readonly runWithProvision: (dispatch: () => Promise<boolean>) => Promise<boolean>
}

export type SessionTurnTargetLookup =
  | { readonly state: 'none' }
  | { readonly state: 'inactive' }
  | { readonly state: 'active'; readonly target: RegisteredSessionTurnTarget }

const targetsBySession = new Map<string, Set<RegisteredSessionTurnTarget>>()

/**
 * Register a mounted session chat controller so interactive plugin turn
 * submissions reuse its active-tab check and pending worktree provisioning.
 */
export function registerAgentSessionTurnTarget(target: RegisteredSessionTurnTarget): () => void {
  let bucket = targetsBySession.get(target.sessionId)
  if (!bucket) {
    bucket = new Set()
    targetsBySession.set(target.sessionId, bucket)
  }
  bucket.add(target)
  return () => {
    const current = targetsBySession.get(target.sessionId)
    if (!current) return
    current.delete(target)
    if (current.size === 0) targetsBySession.delete(target.sessionId)
  }
}

export function findAgentSessionTurnTarget(sessionId: string): SessionTurnTargetLookup {
  const bucket = targetsBySession.get(sessionId)
  if (!bucket || bucket.size === 0) return { state: 'none' }
  for (const target of bucket) {
    if (target.isActive()) return { state: 'active', target }
  }
  return { state: 'inactive' }
}
