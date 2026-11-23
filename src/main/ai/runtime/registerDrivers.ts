import fs from 'node:fs/promises'
import path from 'node:path'

import { application } from '@application'
import { claudeCommandCatalog } from '@cherrystudio/agent-runtime-claude-code/commands'
import { loggerService } from '@logger'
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
import { PiRuntimeDriver } from './pi/PiRuntimeDriver'
import { PiDurableRuntimeDriver } from './piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from './registry'
import type {
  AgentRuntimeConnectInput,
  AgentRuntimeConnection,
  AgentSessionRuntimeDriver,
  OrphanSessionReclaimOptions
} from './types'

const logger = loggerService.withContext('LazyClaudeCodeRuntimeDriver')

class LazyClaudeCodeRuntimeDriver implements AgentSessionRuntimeDriver {
  readonly workspaceRelocation = claudeWorkspaceRelocation
  readonly type = 'claude-code'
  commands() {
    return application.get('ClaudeCodeBinaryService').getStatus().phase === 'ready' ? claudeCommandCatalog : {}
  }

  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Persisted checkpoint JSON is accepted only after the Claude driver schema validates it.
  isForkCheckpoint(value: unknown): boolean {
    return ClaudeForkCheckpointSchema.safeParse(value).success
  }

  private implementationPromise: Promise<AgentSessionRuntimeDriver> | undefined

  validateSession(session: AgentSessionEntity, opts?: { headless?: boolean }): Promise<void> {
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

    for (const projectEntry of await listEntries(projectsRoot)) {
      if (!projectEntry.isDirectory()) continue
      const projectDir = path.resolve(projectsRoot, projectEntry.name)

      for (const entry of await listEntries(projectDir)) {
        // A project dir holds only `{id}.jsonl` and `{id}/`, so either names the session.
        // The dir has to stand on its own: its jsonl sibling may already be gone, and
        // keying solely off the file would strand the transcripts forever.
        const token = entry.isDirectory()
          ? entry.name
          : entry.name.endsWith('.jsonl')
            ? entry.name.slice(0, -'.jsonl'.length)
            : null

        if (!token || keptResumeTokens.has(token)) continue

        for (const target of [path.resolve(projectDir, `${token}.jsonl`), path.resolve(projectDir, token)]) {
          if (await reclaimStale(target, options)) removed.push(target)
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
        const token = entry.isDirectory()
          ? entry.name
          : entry.isFile() && entry.name.endsWith('.jsonl')
            ? entry.name.slice(0, -'.jsonl'.length)
            : null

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

  /** Pure filesystem work like the sweep above, so it never loads the implementation either. */
  readTranscriptEvidence(
    resumeToken: string,
    maxEntries: number
  ): ReturnType<NonNullable<AgentSessionRuntimeDriver['readTranscriptEvidence']>> {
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
  runtimeDriverRegistry.register(new PiRuntimeDriver())
  runtimeDriverRegistry.register(new PiDurableRuntimeDriver())
}
