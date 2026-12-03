import path from 'node:path'

import { application } from '@application'
import { runtimeId } from '@cherrystudio/agent-runtime'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { loggerService } from '@logger'
import { logAiFailure } from '@main/ai/errorReporting'
import { prepareAgentSessionWorkspaceDirectory } from '@main/ai/runtime/agentSessionWorkspace'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { isUniqueModelId } from '@shared/data/types/model'

import { listEntries, reclaimStale } from '../orphanSessionReclaim'
import type { AgentRuntimeConnectInput, AgentSessionRuntimeDriver, OrphanSessionReclaimOptions } from '../types'
import { classifyPiFailure } from './failureFacts'
import { PiForkCheckpointSchema } from './forkCheckpoint'
import { ensureImportedSessionHistory } from './importedSessionHistory'
import { piCommandCapabilities } from './piCommandCatalog'
import { forkPiSession } from './piFork'
import { PiRuntimeConnection } from './PiRuntimeConnection'
import { resolveResumeTokenSessionFile } from './piSessionFile'
import { ensureRetiredSessionHistory, migrateRetiredSessionHistories } from './retiredSessionHistory'
import { piWorkspaceRelocation } from './workspaceRelocation'

const logger = loggerService.withContext('PiRuntimeDriver')

export class PiRuntimeDriver implements AgentSessionRuntimeDriver {
  readonly workspaceRelocation = piWorkspaceRelocation
  readonly type = 'pi'
  readonly commands = piCommandCapabilities
  readonly fork = forkPiSession
  isForkCheckpoint(value: unknown): boolean {
    return PiForkCheckpointSchema.safeParse(value).success
  }
  readonly recoverSessions = migrateRetiredSessionHistories

  async readGoalStatus(context: AgentSessionContextRow) {
    const thread = context.nativeThreadId
    if (!thread) return null
    const file = resolveResumeTokenSessionFile(thread, application.getPath('feature.agents.pi.sessions'))
    if (!file) return null
    const { readPiGoalStatus } = await import('@cherrystudio/agent-runtime-pi')
    const goal = await readPiGoalStatus(file, runtimeId(thread))
    return goal && { ...goal, armed: false }
  }

  async validateSession(session: AgentSessionEntity, opts?: { headless?: boolean }): Promise<void> {
    await ensureImportedSessionHistory(session.id)
    await ensureRetiredSessionHistory(session.id)
    const cwd = session.workspace?.path
    if (!cwd) {
      throw new Error(`pi agent session ${session.id} has no workspace configured`)
    }
    if (!session.agentId) {
      throw new Error(`pi agent session ${session.id} has no agent`)
    }
    const agent = agentService.getAgent(session.agentId)
    // Headless runs execute the agent default, so a stale session override
    // must not fail (or pass) preflight for them.
    const effectiveModel = opts?.headless ? agent?.model : (session.model ?? agent?.model)
    if (!effectiveModel) {
      throw new Error(`pi agent ${session.agentId} has no model configured`)
    }
    await prepareAgentSessionWorkspaceDirectory(session)
  }

  async connect(input: AgentRuntimeConnectInput) {
    if (!isUniqueModelId(input.modelId)) throw new Error('Provider model required')
    await ensureImportedSessionHistory(input.sessionId)
    await ensureRetiredSessionHistory(input.sessionId)
    const connection = new PiRuntimeConnection(input)
    try {
      const opened = await connection.start()
      if (!('status' in opened)) return opened
      await connection.close()
      contexts.rebuildFileBranch(opened.context)
      logger.warn('Rebuilding Pi context from session messages', { sessionId: input.sessionId, reason: opened.reason })
      const replacement = new PiRuntimeConnection(input)
      const rebuilt = await replacement.start()
      if (!('status' in rebuilt)) return rebuilt
      await replacement.close()
      throw new Error(rebuilt.reason)
    } catch (error) {
      logAiFailure(logger, 'Pi startup failed', error, 'agent.pi.start', classifyPiFailure(error))
      await connection.close()
      throw error
    }
  }

  /**
   * pi keeps one flat `{timestamp}_{resumeToken}.jsonl` per session generation
   * (see `resolveResumeTokenSessionFile`), so the token is the stem after the
   * FIRST `_` — the timestamp pi owns has none, but a token legally can. Every
   * file for a claimed token is kept, including files that share an ambiguous identity.
   */
  async reclaimOrphanSessions(
    keptResumeTokens: ReadonlySet<string>,
    options: OrphanSessionReclaimOptions
  ): Promise<{ removed: string[] }> {
    const sessionDir = application.getPath('feature.agents.pi.sessions')
    const removed: string[] = []

    for (const entry of await listEntries(sessionDir)) {
      if (!entry.isFile()) continue
      const token = piResumeTokenOf(entry.name)
      if (!token || keptResumeTokens.has(token)) continue
      const target = path.resolve(sessionDir, entry.name)
      if (await reclaimStale(target, options)) removed.push(target)
    }

    return { removed }
  }
}

/**
 * `{timestamp}_{resumeToken}.jsonl` → the token, or null when the name is not pi's.
 * Splits on the FIRST `_`: pi's timestamp prefix is dash-only, but `_` is a legal
 * token character, so splitting on the last one truncates the token and would
 * make a still-claimed session look orphaned.
 */
function piResumeTokenOf(fileName: string): string | null {
  if (!fileName.endsWith('.jsonl')) return null
  const stem = fileName.slice(0, -'.jsonl'.length)
  const separator = stem.indexOf('_')
  if (separator < 0) return null
  const token = stem.slice(separator + 1)
  return token.length > 0 ? token : null
}
