import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'

import { application } from '@application'
import { loggerService } from '@logger'
import type { AgentConfiguration } from '@shared/data/types/agent'

import { agentDataDirectoryPath } from '../agentDataDirectory'
import {
  buildBootstrapInstructions,
  hasSubstantiveIdentityContent,
  type InheritedUserProfile,
  shouldSuppressInheritedUserProfile,
  USER_CONTENT_THRESHOLD
} from '../bootstrap'
import { resolveAgentCapabilities } from '../builtin/builtinAgentCapabilities'
import { readSharedUserProfileSource } from '../sharedUserProfile'

const logger = loggerService.withContext('PromptBuilder')
const PROMPT_FILE_CACHE_TTL_MS = 30 * 60 * 1000
const promptFileCacheKey = (filePath: string) => `agent:prompt-file:${filePath}`

/**
 * Resolve a filename within a directory using case-insensitive matching.
 * Returns the full path if found (preferring exact match), or undefined.
 */
async function resolveFile(dir: string, name: string, failOnError = false): Promise<string | undefined> {
  const exact = path.join(dir, name)
  try {
    const fileStat = await lstat(exact)
    if (fileStat.isFile() && !fileStat.isSymbolicLink()) return exact
    if (fileStat.isSymbolicLink()) logger.warn('Ignoring symbolic link in agent prompt data', { path: exact })
    if (failOnError) throw new Error(`Required agent prompt file is not a regular file: ${exact}`)
    return undefined
  } catch (error) {
    if (failOnError && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    // exact match not found, try case-insensitive
  }

  try {
    const entries = await readdir(dir)
    const target = name.toLowerCase()
    const match = entries.find((e) => e.toLowerCase() === target)
    if (!match) return undefined
    const matchedPath = path.join(dir, match)
    const fileStat = await lstat(matchedPath)
    if (fileStat.isFile() && !fileStat.isSymbolicLink()) return matchedPath
    if (fileStat.isSymbolicLink()) logger.warn('Ignoring symbolic link in agent prompt data', { path: matchedPath })
    if (failOnError) throw new Error(`Required agent prompt file is not a regular file: ${matchedPath}`)
    return undefined
  } catch (error) {
    if (failOnError) throw error
    return undefined
  }
}

async function isRealDirectory(dir: string): Promise<boolean> {
  try {
    const directoryStat = await lstat(dir)
    if (directoryStat.isSymbolicLink()) {
      logger.warn('Ignoring symbolic-link directory in agent prompt data', { path: dir })
      return false
    }
    return directoryStat.isDirectory()
  } catch {
    return false
  }
}

type CacheEntry = {
  mtimeMs: number
  ctimeMs: number
  size: number
  ino: number
  content: string
}

/**
 * How the agent's base system prompt should be established, decided from the
 * workspace and the Agent's environment policy and kept free of any SDK type:
 *
 * - `native` — no eligible workspace `system.md`; the runtime uses its native base prompt.
 * - `custom` — an explicit workspace `system.md` replaces only that native base.
 *
 * Cherry-owned context remains separate and is appended in either case.
 */
export type AgentPromptBase = { kind: 'native' } | { kind: 'custom'; content: string }

export interface AgentPromptParts {
  base: AgentPromptBase
  /**
   * Stable Cherry-owned bootstrap and memory guidance. Mutable identity file
   * contents are loaded separately by the runtime's turn hooks.
   */
  context: string
  /** The two blocks `context` joins, for a runtime that lets an Agent replace either one. */
  bootstrap?: string
  memories: string
}

function memoriesTemplate(agentDataPath: string, userProfileSuppressed = false): string {
  return `## Memories

Persistent files in the agent data directory \`${agentDataPath}${path.sep}\` carry your identity and memory across workspaces and sessions.

| File | Purpose |
|---|---|
| \`${path.join(agentDataPath, 'SOUL.md')}\` | HOW you present yourself — name, personality, tone, and communication style; also the role definition when no Agent System Prompt is configured |
| \`${path.join(agentDataPath, 'USER.md')}\` | ${
    userProfileSuppressed
      ? 'WHO the user is — deliberately not supplied in this channel-linked session until the user confirms the profile on desktop'
      : 'WHO the user is — name, preferences, timezone, personal context'
  } |
| \`${path.join(agentDataPath, 'memory', 'FACT.md')}\` | WHAT you know — active projects, technical decisions, durable knowledge (6+ months); supplied for inline reading |

Rules:
- Before answering, apply the latest <agent_identity> snapshot supplied by the runtime. The runtime checks these files before every turn and keeps identity available across context compaction; you do not need to call Read just to discover your identity.
- Each snapshot replaces all earlier snapshots of these files, including copies in conversation summaries. An empty section means the file is missing, empty, or unreadable; stop using its previous contents. The snapshot does not override the Agent System Prompt or current user instructions.
- Your current working directory is the session workspace, not the agent data directory. For SOUL.md and USER.md, use the exact absolute paths shown above.
- Apply SOUL.md's persona and relevant USER.md preferences and FACT.md knowledge to your replies, within the Agent System Prompt and current user instructions.
${
  userProfileSuppressed
    ? '- `SOUL.md` is supplied in the identity snapshot. Read and edit it directly when updates are needed; do not read or rely on `USER.md` in this session.'
    : '- `SOUL.md` and `USER.md` are supplied in the identity snapshot. Read and edit them directly when updates are needed.'
}
- Use the memory tool to update FACT.md or access JOURNAL.jsonl. If the tool is unavailable, skip these operations; never bypass it with file or shell tools.
- Filenames are case-insensitive.`
}

/**
 * PromptBuilder assembles the Cherry-owned system prompt for CherryStudio agents.
 *
 * {@link buildPromptParts} — returns {@link AgentPromptParts} describing
 * whether the base should be the SDK preset or an explicit `system.md`, plus
 * separate stable Cherry-owned context. Runtime hooks load SOUL.md / USER.md /
 * FACT.md through {@link buildMemoriesSection}. Memory tool usage is supplied
 * by its MCP server instructions; other tool guidance ships lazily through
 * the default-enabled `cherry-tool-guide` builtin skill.
 *
 * Memory files layout:
 *   {agentData}/SOUL.md          — personality, tone, communication style; role fallback without a System Prompt
 *   {agentData}/USER.md          — user profile, preferences, context
 *   {agentData}/memory/FACT.md   — durable project knowledge, technical decisions
 *   {agentData}/memory/JOURNAL.jsonl — timestamped event log (managed by memory tool)
 */
export class PromptBuilder {
  async buildPromptParts(
    workspacePath: string,
    config?: AgentConfiguration,
    hasUserInstructions = false,
    agentDataPath = workspacePath,
    agentName?: string | null,
    configTool?: string,
    /**
     * Whether this is a desktop (non-channel) session for inherited-profile
     * bootstrap. Channel-linked sessions pass `false`: they receive neither
     * the inherited-profile confirmation (which would summarize a copied
     * personal profile to external participants) nor the opt-in write-back
     * to the sibling Agent this profile was inherited from; both must wait
     * for sender-identity isolation. The deferred profile content itself is
     * likewise desktop-only (see {@link resolveInheritedUserProfile}).
     */
    sharedProfileWriteBackEnabled = true,
    /**
     * Database-backed revalidation of the recorded inheritance source
     * (#25615): the source was eligible at creation, but by first-bootstrap
     * time it may have been trashed/deleted or become channel-linked (so
     * its `USER.md` may since have been written from external answers).
     * The production caller (`buildAgentPrompt`) supplies this check;
     * omitted means no source is presented or named (fail closed), so a
     * filesystem-only caller can never surface a deferred profile.
     */
    isSharedProfileSourceEligible?: (sourceAgentId: string) => boolean
  ): Promise<AgentPromptParts> {
    const contextParts: string[] = []

    // File presence is the explicit choice: even an empty system.md replaces only
    // the SDK base preset, while Cherry-owned context remains appended separately.
    const systemPath =
      resolveAgentCapabilities({ configuration: config }).environment === 'open'
        ? await resolveFile(workspacePath, 'system.md', true)
        : undefined
    const base: AgentPromptBase = systemPath
      ? { kind: 'custom', content: await this.readCachedFile(systemPath, path.dirname(systemPath), true) }
      : { kind: 'native' }

    // Bootstrap detection: inject bootstrap instructions if not completed
    const needsBootstrap = await this.shouldRunBootstrap(agentDataPath, config)
    const inheritedUserProfile = needsBootstrap
      ? await this.resolveInheritedUserProfile(
          agentDataPath,
          config,
          sharedProfileWriteBackEnabled,
          isSharedProfileSourceEligible
        )
      : undefined
    const bootstrap = needsBootstrap
      ? `${buildBootstrapInstructions(hasUserInstructions, agentName, configTool, inheritedUserProfile)}\n\nDuring bootstrap, write persona and user-profile files at these exact absolute paths:\n- ${path.join(agentDataPath, 'SOUL.md')}\n- ${path.join(agentDataPath, 'USER.md')}`
      : undefined
    if (bootstrap) {
      contextParts.push(bootstrap)
      logger.info('Bootstrap mode active — injecting onboarding instructions')
    }

    const memories = memoriesTemplate(
      agentDataPath,
      shouldSuppressInheritedUserProfile(config, !sharedProfileWriteBackEnabled)
    )
    contextParts.push(memories)

    return { base, context: contextParts.join('\n\n'), bootstrap, memories }
  }

  /**
   * Build a "## Agent Knowledge" section that loads just the agent's
   * `memory/FACT.md` content. This is the recall side of
   * the cross-session learning loop — agents write durable knowledge to
   * FACT.md via \`mcp__agent-memory__memory\` action="update", and this method
   * loads it back into the system prompt at the start of the next session so
   * the agent remembers what it learned (e.g. parameter shapes that previously
   * failed, project conventions, user corrections).
   *
   * Distinct from {@link buildMemoriesSection} which also
   * includes the SOUL.md / USER.md persona files. Returns undefined when no
   * FACT.md exists, so callers can omit the section entirely rather than
   * emitting an empty wrapper.
   */
  async buildFactsSection(agentDataPath: string): Promise<string | undefined> {
    const memoryDir = path.join(agentDataPath, 'memory')
    if (!(await isRealDirectory(memoryDir))) return undefined
    const factPath = await resolveFile(memoryDir, 'FACT.md')
    if (!factPath) return undefined

    const content = await this.readCachedFile(factPath, agentDataPath)
    if (!content) return undefined

    return `## Agent Knowledge

These are durable facts and lessons accumulated across this agent's past sessions. Trust them as ground truth unless you have direct evidence they're wrong.

<facts>
${content}
</facts>`
  }

  // Role instructions do not prove persona setup is complete; they only select the onboarding flow.
  private async shouldRunBootstrap(agentDataPath: string, config?: AgentConfiguration): Promise<boolean> {
    if (config?.bootstrap_completed === true) {
      return false
    }
    if (config?.bootstrap_completed === false) {
      return true
    }
    // Legacy migration: if SOUL.md already has real content, treat as completed
    const soulPath = await resolveFile(agentDataPath, 'SOUL.md')
    if (soulPath) {
      const content = await this.readCachedFile(soulPath, agentDataPath)
      if (content && hasSubstantiveIdentityContent(content)) {
        return false
      }
    }

    return true
  }

  /**
   * The inherited profile this Agent's bootstrap should confirm instead of
   * asking from scratch, resolved in desktop sessions only:
   *
   * - A substantive own `USER.md` (legacy Agents, or a profile this Agent
   *   already wrote during an earlier setup) is confirmed from the identity
   *   snapshot as before.
   * - Otherwise, when creation recorded a source Agent, the source's
   *   substantive `USER.md` is read from the sibling and returned as deferred
   *   `content` for the bootstrap block. Creation deliberately copies no
   *   content into the new Agent (#25615): until the user confirms the
   *   profile in this desktop conversation — at which point bootstrap writes
   *   this Agent's own `USER.md` — the profile exists nowhere in this Agent's
   *   files or identity snapshot, so a later channel binding cannot surface
   *   it to external participants through either delivery path or file reads.
   * - The write-back source path is named only when the sibling file still
   *   exists and the source still qualifies (see below).
   *
   * In both cases the recorded source must still be eligible at
   * first-bootstrap time (`isSharedProfileSourceEligible`, supplied by the
   * production caller with database state): a source trashed/deleted since
   * creation, or one that became channel-linked in the meantime (its
   * profile may since have been written from external answers), is neither
   * presented nor named as a write-back target. Without an eligibility
   * check no source is presented or named (fail closed).
   *
   * Channel-linked sessions (`sharedProfileWriteBackEnabled === false`) get
   * no inherited profile at all: confirming would instruct the model to
   * summarize a copied personal profile in a conversation whose replies are
   * delivered to external channel participants, and cross-agent write-back
   * must wait for sender-identity isolation. Those sessions keep the
   * standard learn-about-the-user bootstrap wording.
   */
  private async resolveInheritedUserProfile(
    agentDataPath: string,
    config: AgentConfiguration | undefined,
    sharedProfileWriteBackEnabled = true,
    isSharedProfileSourceEligible?: (sourceAgentId: string) => boolean
  ): Promise<InheritedUserProfile | undefined> {
    if (!sharedProfileWriteBackEnabled) return undefined
    const sourceAgentId = config?.shared_user_profile_source_agent_id
    const sourceEligible = sourceAgentId !== undefined && isSharedProfileSourceEligible?.(sourceAgentId) === true

    const userPath = await resolveFile(agentDataPath, 'USER.md')
    const ownContent = userPath ? await this.readCachedFile(userPath, agentDataPath) : undefined
    if (ownContent && hasSubstantiveIdentityContent(ownContent, USER_CONTENT_THRESHOLD)) {
      if (!sourceAgentId || !sourceEligible) return {}
      try {
        const sourceDataPath = agentDataDirectoryPath(path.dirname(agentDataPath), sourceAgentId)
        const sourceUserPath = await resolveFile(sourceDataPath, 'USER.md')
        return sourceUserPath ? { sourceUserPath } : {}
      } catch {
        // A malformed recorded source id simply offers no write-back path.
        return {}
      }
    }

    if (!sourceAgentId || !sourceEligible) return undefined
    const source = await readSharedUserProfileSource(path.dirname(agentDataPath), sourceAgentId).catch(() => undefined)
    return source ? { content: source.content, sourceUserPath: source.userPath } : undefined
  }

  /**
   * Load a complete, replaceable identity snapshot, including explicitly empty sections.
   *
   * `includeUserProfile: false` withholds the `USER.md` section (rendered
   * explicitly empty, so a later unsuppressed snapshot still replaces it):
   * channel-linked sessions use it for Agents whose inherited profile has
   * not been confirmed on desktop yet (see
   * {@link shouldSuppressInheritedUserProfile}), so no delivery path — Claude
   * hooks or Pi durable sections — can surface an unconfirmed copied profile
   * to external participants.
   */
  async buildMemoriesSection(agentDataPath: string, options: { includeUserProfile?: boolean } = {}): Promise<string> {
    return `<agent_identity>\n${(await this.buildMemoriesContext(agentDataPath, options)).text}\n</agent_identity>`
  }

  /** The snapshot without its `<agent_identity>` tag: Pi adds the tag to every prompt section itself. */
  async buildMemoriesContext(agentDataPath: string, options: { includeUserProfile?: boolean } = {}) {
    const memoryDir = path.join(agentDataPath, 'memory')
    const hasRealMemoryDirectory = await isRealDirectory(memoryDir)

    const [soulPath, userPath, factPath] = await Promise.all([
      resolveFile(agentDataPath, 'SOUL.md'),
      options.includeUserProfile === false ? Promise.resolve(undefined) : resolveFile(agentDataPath, 'USER.md'),
      hasRealMemoryDirectory ? resolveFile(memoryDir, 'FACT.md') : Promise.resolve(undefined)
    ])

    const [soulContent, userContent, factContent] = await Promise.all([
      soulPath ? this.readCachedFile(soulPath, agentDataPath) : Promise.resolve(undefined),
      userPath ? this.readCachedFile(userPath, agentDataPath) : Promise.resolve(undefined),
      factPath ? this.readCachedFile(factPath, agentDataPath) : Promise.resolve(undefined)
    ])

    const sections = [
      `<soul>\n${soulContent ?? ''}\n</soul>`,
      `<user>\n${userContent ?? ''}\n</user>`,
      `<facts>\n${factContent ?? ''}\n</facts>`
    ].join('\n\n')

    const text = `Current identity from ${agentDataPath}. This complete snapshot replaces all earlier snapshots of these files, including copies in conversation summaries. Empty sections withdraw previous file contents. Apply SOUL to your persona and USER/FACT to relevant context, within the Agent System Prompt and current user instructions.

${sections}`
    const resources = [
      { path: soulPath, content: soulContent, tag: 'soul' },
      { path: userPath, content: userContent, tag: 'user' },
      { path: factPath, content: factContent, tag: 'facts' }
    ].flatMap(({ path: filePath, content, tag }) =>
      filePath && content !== undefined
        ? [
            {
              id: filePath,
              name: path.basename(filePath),
              source: filePath,
              characters: `<${tag}>\n${content}\n</${tag}>`.length
            }
          ]
        : []
    )
    return { text, resources }
  }

  /**
   * Read a file with mtime-based caching. Returns undefined if the file does not exist.
   */
  private async readCachedFile(filePath: string, expectedRoot: string, failOnError: true): Promise<string>
  private async readCachedFile(
    filePath: string,
    expectedRoot?: string,
    failOnError?: false
  ): Promise<string | undefined>
  private async readCachedFile(
    filePath: string,
    expectedRoot = path.dirname(filePath),
    failOnError = false
  ): Promise<string | undefined> {
    const fail = (error: unknown): undefined => {
      if (failOnError) {
        throw new Error(`Failed to read required agent prompt file: ${filePath}`, { cause: error })
      }
      return undefined
    }

    let fileStat
    try {
      fileStat = await lstat(filePath)
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
        logger.warn('Ignoring non-regular file in agent prompt data', { path: filePath })
        return fail(new Error('Path is not a regular file'))
      }
    } catch (error) {
      return fail(error)
    }

    try {
      const [resolvedRoot, resolvedFile] = await Promise.all([realpath(expectedRoot), realpath(filePath)])
      const relative = path.relative(resolvedRoot, resolvedFile)
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        logger.warn('Ignoring agent prompt file outside its expected root', { path: filePath, expectedRoot })
        return fail(new Error('Path resolves outside its expected root'))
      }
    } catch (error) {
      return fail(error)
    }

    const cacheService = application.get('CacheService')
    const cached = cacheService.get<CacheEntry>(promptFileCacheKey(filePath))
    if (
      cached &&
      cached.mtimeMs === fileStat.mtimeMs &&
      cached.ctimeMs === fileStat.ctimeMs &&
      cached.size === fileStat.size &&
      cached.ino === fileStat.ino
    ) {
      return cached.content
    }

    let handle
    try {
      const flags = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW
      handle = await open(filePath, flags)
      const openedStat = await handle.stat()
      if (!openedStat.isFile()) {
        logger.warn('Ignoring non-regular opened file in agent prompt data', { path: filePath })
        return undefined
      }
      const content = await handle.readFile('utf-8')
      const trimmed = content.trim()
      cacheService.set(
        promptFileCacheKey(filePath),
        {
          mtimeMs: openedStat.mtimeMs,
          ctimeMs: openedStat.ctimeMs,
          size: openedStat.size,
          ino: openedStat.ino,
          content: trimmed
        },
        PROMPT_FILE_CACHE_TTL_MS
      )
      logger.debug(`Loaded ${path.basename(filePath)}`, { path: filePath, length: trimmed.length })
      return trimmed
    } catch (error) {
      logger.error(`Failed to read ${filePath}`, error as Error)
      return fail(error)
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }
}
