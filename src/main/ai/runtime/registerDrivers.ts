import type { Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { validate as isUuid } from 'uuid'

import { application } from '@application'
import { claudeCommandCatalog } from '@cherrystudio/agent-runtime-claude-code/commands'
import { hasPendingRestore } from '@data/db/restore/restoreJournal'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { loggerService } from '@logger'
import { asHarnessContextId } from '@main/ai/agentSession/threadOwnership'
import { AgentSessionForkError, type RuntimeForkInput, type RuntimeForkResult } from '@main/ai/runtime/fork'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import {
  ClaudeForkCheckpointSchema,
  claudeWorkspaceRelocation,
  createClaudeCodeRuntimeDriver,
  readClaudeTranscriptEvidence
} from './claudeCode'
import { LocalRuntimeDriver } from './LocalRuntimeDriver'
import { listEntries, reclaimStale } from './orphanSessionReclaim'
import { PiDurableRuntimeDriver } from './piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from './registry'
import type {
  AgentRuntimeConnectInput,
  AgentRuntimeConnection,
  AgentSessionRuntimeDriver,
  OrphanSessionReclaimOptions
} from './types'
import { mintVerifiedStorageReclaim, unlinkVerifiedStorage } from './verifiedStorageUnlink'

const logger = loggerService.withContext('LazyClaudeCodeRuntimeDriver')

function isSafeSinglePathSegment(segment: string): boolean {
  return (
    Boolean(segment.trim()) &&
    segment === segment.trim() &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('\0')
  )
}

function isDirectChildPath(parentDir: string, targetPath: string): boolean {
  return path.dirname(targetPath) === parentDir && targetPath !== parentDir
}

/** Claude Code session artifacts are always UUID-keyed (`{uuid}.jsonl` and `{uuid}/`); project dirs like `memory/` are never tokens. */
function extractClaudeSessionToken(entry: Dirent): string | null {
  const candidate = entry.isDirectory()
    ? entry.name
    : entry.isFile() && entry.name.endsWith('.jsonl')
      ? entry.name.slice(0, -'.jsonl'.length)
      : null
  return candidate && isUuid(candidate) ? candidate : null
}

/** System workspace slugs end with `-system-YYYY-MM-DD-<sessionId>` (1:1 with an `agent_session`). */
const SYSTEM_WORKSPACE_PROJECT_SUFFIX =
  /-system-\d{4}-\d{2}-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

function extractSystemWorkspaceSessionId(projectDirName: string): string | null {
  const match = SYSTEM_WORKSPACE_PROJECT_SUFFIX.exec(projectDirName)
  return match ? match[1].toLowerCase() : null
}

function isLiveClaudeTokenClaimed(token: string): boolean {
  if (!application.isReady()) return false
  if (application.get('AgentSessionRuntimeService')?.listClaimedResumeTokens?.().has(token)) return true
  try {
    if (application.get('ClaudeCodeWarmQueryManager')?.listClaimedResumeTokens?.().has(token)) return true
  } catch {
    // Warm query manager may be unregistered in isolated unit tests.
  }
  return false
}

class LazyClaudeCodeRuntimeDriver implements AgentSessionRuntimeDriver {
  readonly workspaceRelocation = claudeWorkspaceRelocation
  readonly type = 'claude-code'
  commands() {
    return application.get('ClaudeCodeBinaryService').getStatus().phase === 'ready' ? claudeCommandCatalog : {}
  }

  isForkCheckpoint(value: unknown): boolean {
    return ClaudeForkCheckpointSchema.safeParse(value).success
  }

  private implementationPromise: Promise<AgentSessionRuntimeDriver> | undefined

  validateSession(session: AgentSessionEntity, opts?: { useAgentDefaultModel?: boolean }): Promise<void> {
    return this.loadImplementation().then((driver) => driver.validateSession(session, opts))
  }

  connect(input: AgentRuntimeConnectInput): Promise<AgentRuntimeConnection> {
    return this.loadImplementation().then((driver) => driver.connect(input))
  }

  async fork(input: RuntimeForkInput): Promise<RuntimeForkResult> {
    input.signal.throwIfAborted()
    const driver = await this.loadImplementation()
    input.signal.throwIfAborted()
    if (!driver.fork) throw new AgentSessionForkError('unsupported_checkpoint')
    return driver.fork(input)
  }

  retryWorkspaceCleanup(usageId: string): Promise<boolean> {
    return application.get('ClaudeCodeWarmQueryManager').retryWorkspaceCleanup(usageId)
  }

  onSessionIdle(sessionId: string): void {
    void this.loadImplementation().then((driver) => driver.onSessionIdle?.(sessionId))
  }

  /**
   * Claude Code stores `{projects}/{cwd-slug}/{sessionId}.jsonl` plus a
   * `{sessionId}/` subagent-transcript directory, both keyed by the session id
   * Cherry persists as the resume token — so this mirrors the SDK's own
   * `deleteSession`, scoped to Cherry's config dir.
   *
   * It is deliberately NOT the SDK call: `listSessions` / `deleteSession`
   * resolve the config dir from the *calling* process's `CLAUDE_CONFIG_DIR`,
   * which Cherry only ever sets on the spawned child — in-process they would
   * reach the user's own `~/.claude`. Sessions run under the Claude-login
   * provider live there by design and are never swept.
   *
   * Runs without loading the implementation: this is pure filesystem work.
   */
  async reclaimOrphanSessions(
    keptResumeTokens: ReadonlySet<string>,
    options: OrphanSessionReclaimOptions
  ): Promise<{ removed: string[] }> {
    const projectsRoot = application.getPath('feature.agents.claude.projects')
    const removed: string[] = []

    const survivingLower = options.survivingSessionIds
      ? new Set([...options.survivingSessionIds].map((id) => id.toLowerCase()))
      : undefined

    for (const projectEntry of await listEntries(projectsRoot)) {
      if (!projectEntry.isDirectory()) continue
      const projectDir = path.resolve(projectsRoot, projectEntry.name)
      const systemSessionId = extractSystemWorkspaceSessionId(projectEntry.name)
      const isSurvivingSystemSession = Boolean(systemSessionId && survivingLower?.has(systemSessionId))
      const seenTokens = new Set<string>()
      let removedFromProject = false
      for (const entry of await listEntries(projectDir)) {
        const token = extractClaudeSessionToken(entry)
        if (!token || seenTokens.has(token) || keptResumeTokens.has(token)) continue
        seenTokens.add(token)
        if (isSurvivingSystemSession) {
          // Explicitly reclaimable contexts were already handled by the positive-set pass;
          // an untracked token under a live system-workspace session signals a DB/disk desync, so preserve it.
          logger.warn('Preserving untracked Claude transcript under surviving system workspace session', {
            sessionId: systemSessionId,
            projectDir,
            token
          })
          continue
        }
        for (const target of [path.resolve(projectDir, `${token}.jsonl`), path.resolve(projectDir, token)]) {
          if (await reclaimStale(target, options)) {
            removed.push(target)
            removedFromProject = true
          }
        }
      }
      if (!removedFromProject) continue
      try {
        await fs.rmdir(projectDir)
        removed.push(projectDir)
      } catch (error) {
        if (!['ENOTEMPTY', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          logger.warn('Failed to remove empty Claude project directory', { projectDir, error })
        }
      }
    }

    return { removed }
  }

  async reclaimPurgedSessions(purgedResumeTokens: ReadonlySet<string>): Promise<{ removed: string[] }> {
    const projectsRoot = application.getPath('feature.agents.claude.projects')
    const removed: string[] = []

    for (const projectEntry of await listEntries(projectsRoot)) {
      if (!projectEntry.isDirectory()) continue
      const projectDir = path.resolve(projectsRoot, projectEntry.name)
      let removedFromProject = false
      for (const entry of await listEntries(projectDir)) {
        const token = extractClaudeSessionToken(entry)
        if (!token || !purgedResumeTokens.has(token)) continue

        const target = path.resolve(projectDir, entry.name)
        try {
          await fs.rm(target, { recursive: true, force: true })
          removed.push(target)
          removedFromProject = true
        } catch (error) {
          logger.warn('Failed to reclaim purged session artifact — retried next sweep', { target, error })
        }
      }
      if (!removedFromProject) continue
      try {
        await fs.rmdir(projectDir)
        removed.push(projectDir)
      } catch (error) {
        if (!['ENOTEMPTY', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          logger.warn('Failed to remove empty Claude project directory', { projectDir, error })
        }
      }
    }

    return { removed }
  }

  /** Scoped autoGC for an explicitly reclaimable Claude transcript outside the send hot path. */
  async reclaimTranscript(contextId: string, nativeThreadId: string, configDir?: string | null): Promise<string[]> {
    if (hasPendingRestore() || !isSafeSinglePathSegment(nativeThreadId)) return []
    if (contexts.isNativeThreadClaimed('claude-code', nativeThreadId) || isLiveClaudeTokenClaimed(nativeThreadId)) {
      return []
    }
    const roots = new Set<string>([application.getPath('feature.agents.claude.projects')])
    let resolvedConfigDir = configDir ?? undefined
    if (!resolvedConfigDir) {
      try {
        const ctx = contexts.context(contextId)
        if (ctx.runtimeKind === 'claude-code') resolvedConfigDir = ctx.runtimeMeta?.configDir
      } catch {
        // Context row missing or unavailable; fall back to default Claude projects root.
      }
    }
    if (resolvedConfigDir) {
      roots.add(path.join(resolvedConfigDir, 'projects'))
    }
    const removed: string[] = []
    let hadError = false
    for (const projectsRoot of roots) {
      for (const projectEntry of await listEntries(projectsRoot)) {
        if (!projectEntry.isDirectory()) continue
        const projectDir = path.resolve(projectsRoot, projectEntry.name)
        let removedFromProject = false
        const jsonlTarget = path.resolve(projectDir, `${nativeThreadId}.jsonl`)
        if (isDirectChildPath(projectDir, jsonlTarget)) {
          try {
            const stat = await fs.lstat(jsonlTarget)
            if (stat.isFile() && !stat.isSymbolicLink()) {
              if (
                hasPendingRestore() ||
                contexts.isNativeThreadClaimed('claude-code', nativeThreadId) ||
                isLiveClaudeTokenClaimed(nativeThreadId)
              ) {
                return removed
              }
              const proof = mintVerifiedStorageReclaim(asHarnessContextId(contextId), 'claude-code', jsonlTarget)
              if (await unlinkVerifiedStorage(proof)) {
                removed.push(jsonlTarget)
                removedFromProject = true
              } else {
                hadError = true
              }
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
              hadError = true
              logger.warn('Failed to reclaim Claude transcript file — retained for sweep', { jsonlTarget, error })
            }
          }
        }
        const subagentDir = path.resolve(projectDir, nativeThreadId)
        if (isDirectChildPath(projectDir, subagentDir)) {
          try {
            const dirStat = await fs.lstat(subagentDir)
            if (dirStat.isDirectory() && !dirStat.isSymbolicLink()) {
              if (
                hasPendingRestore() ||
                contexts.isNativeThreadClaimed('claude-code', nativeThreadId) ||
                isLiveClaudeTokenClaimed(nativeThreadId)
              ) {
                return removed
              }
              const proof = mintVerifiedStorageReclaim(asHarnessContextId(contextId), 'claude-code', subagentDir)
              if (await unlinkVerifiedStorage(proof)) {
                removed.push(subagentDir)
                removedFromProject = true
              } else {
                hadError = true
              }
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
              hadError = true
              logger.warn('Failed to reclaim Claude subagent dir — retained for sweep', { subagentDir, error })
            }
          }
        }
        if (removedFromProject) {
          try {
            await fs.rmdir(projectDir)
          } catch (error) {
            if (!['ENOTEMPTY', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) {
              logger.warn('Failed to remove empty Claude project directory', { projectDir, error })
            }
          }
        }
      }
    }
    if (!hadError) {
      try {
        contexts.clearReclaimedNativeThreadId(contextId, nativeThreadId)
      } catch {
        // Context row may already be deleted or unavailable in isolated tests.
      }
    }
    return removed
  }

  /** Pure filesystem work like the sweep above, so it never loads the implementation either. */
  readTranscriptEvidence(resumeToken: string, maxEntries: number): Promise<Record<string, unknown>[] | undefined> {
    return readClaudeTranscriptEvidence(application.getPath('feature.agents.claude.projects'), resumeToken, maxEntries)
  }

  private loadImplementation(): Promise<AgentSessionRuntimeDriver> {
    this.implementationPromise ??= createClaudeCodeRuntimeDriver()
    return this.implementationPromise
  }
}

/** Register every built-in runtime at the AgentSessionRuntimeService lifecycle boundary. */
export function registerRuntimeDrivers(): void {
  runtimeDriverRegistry.register(new LocalRuntimeDriver())
  runtimeDriverRegistry.register(new LazyClaudeCodeRuntimeDriver())
  runtimeDriverRegistry.register(new PiDurableRuntimeDriver())
}
