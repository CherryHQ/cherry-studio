import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { application } from '@application'
import {
  buildAttachedSkillPromptAppendix,
  buildGatewaySkillCommandPrompt,
  buildSkillCommandPrompt,
  skillCommand,
  type RuntimeSkillCommand
} from '@cherrystudio/agent-runtime'
import { claudeSkillMountAdapter } from '@cherrystudio/agent-runtime-claude-code'
import {
  computeMountedSkillsDigest,
  type CliSkillMountAdapter,
  type SkillMountHost
} from '@cherrystudio/agent-runtime/stdio'
import { agentService } from '@data/services/AgentService'
import { loggerService } from '@logger'
import { agentDataDirectoryPath, unlinkNestedSymlinks } from '@main/ai/agents/agentDataDirectory'
import type { AttachedLocalSkillDescriptor } from '@main/ai/mcp/servers/localAgentSkillsServer'
import { listSessionEnabledSkills, type SessionSkillOptions } from '@main/ai/skills/sessionSkills'
import { skillService } from '@main/ai/skills/SkillService'
import { findSkillMdPath } from '@main/utils/markdownParser'
import { isAgentSkillName, parseAgentSlashCommand } from '@shared/ai/agentSessionSlashCommands'
import { getLocalAgentPreset } from '@shared/ai/localAgent'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'

import { newestMtimeMs } from './orphanSessionReclaim'
import { expandComposerSkillChips } from './skillCommands'
import type { OrphanSessionReclaimOptions } from './types'

const logger = loggerService.withContext('LocalAgentSkillMount')

export { computeMountedSkillsDigest }

export type LocalAgentSkillMountResult =
  | { mode: 'none' }
  | { mode: 'claude-plugin'; pluginPath: string }
  | { mode: 'fallback'; reason: string }

const SKILL_MOUNT_ADAPTERS: Partial<Record<string, CliSkillMountAdapter>> = {
  'native-plugin': claudeSkillMountAdapter
}

function symlinkType(isDirectory: boolean): 'junction' | 'dir' | 'file' {
  if (process.platform === 'win32') return isDirectory ? 'junction' : 'file'
  return isDirectory ? 'dir' : 'file'
}

async function ensureSymlink(target: string, linkPath: string, isDirectory: boolean): Promise<void> {
  try {
    const stat = await fs.lstat(linkPath)
    if (stat.isSymbolicLink()) {
      const existing = await fs.readlink(linkPath)
      if (path.resolve(path.dirname(linkPath), existing) === path.resolve(target)) return
      await fs.unlink(linkPath)
    } else {
      await fs.rm(linkPath, { recursive: true, force: true })
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await fs.symlink(target, linkPath, symlinkType(isDirectory))
}

async function pruneManagedEntries(dir: string, keep: ReadonlySet<string>): Promise<void> {
  let entries: string[]
  try {
    entries = await fs.readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  for (const name of entries) {
    if (keep.has(name)) continue
    const entryPath = path.join(dir, name)
    const stat = await fs.lstat(entryPath)
    if (stat.isSymbolicLink()) await fs.unlink(entryPath)
    else await fs.rm(entryPath, { recursive: true, force: true })
  }
}

function isSymlinkPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EPERM' || code === 'EACCES'
}

function resolveContainedMountPath(mountRoot: string, relativePath: string): string {
  const resolvedRoot = path.resolve(mountRoot)
  const resolvedTarget = path.resolve(resolvedRoot, relativePath)
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Skill mount path escapes mount root: ${relativePath}`)
  }
  return resolvedTarget
}

export function hashSessionSkillMountDir(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 16)
}

/** Create preset-blind safe filesystem primitives rooted at the session's `skill-mounts/` directory. */
export function createSessionSkillMountHost(mountRoot: string): SkillMountHost {
  return {
    async stageSessionSkillsDir(skills, subPath = 'skills') {
      const skillsPath = resolveContainedMountPath(mountRoot, subPath)
      await fs.mkdir(skillsPath, { recursive: true })
      const keep = new Set<string>()
      for (const skill of skills) {
        keep.add(skill.folderName)
        await ensureSymlink(skill.directory, path.join(skillsPath, skill.folderName), true)
      }
      await pruneManagedEntries(skillsPath, keep)
      return { rootPath: skillsPath, skillsPath }
    },
    async writeSessionFile(relativePath, content) {
      const targetPath = resolveContainedMountPath(mountRoot, relativePath)
      await fs.mkdir(path.dirname(targetPath), { recursive: true })
      await fs.writeFile(targetPath, content, 'utf8')
      return targetPath
    }
  }
}

/** Resolve all session-eligible Cherry skills for a local Agent. */
export async function resolveCustomLocalAgentSkills(
  agentId: string,
  options?: SessionSkillOptions
): Promise<AttachedLocalSkillDescriptor[]> {
  const agent = agentService.getAgent(agentId)
  if (!agent) return []
  const skills = await listSessionEnabledSkills(agent, options)
  return skills.map((skill) => ({
    id: skill.id,
    name: skill.name,
    folderName: skill.folderName,
    description: skill.description ?? '',
    directory: skillService.getInstalledSkillDirectory(skill)
  }))
}

/**
 * Prepare a session-scoped skill mount using the preset's declared `skillMount.mode`.
 * Main stays preset-blind; runtimes without a registered native adapter fall back to `mcp-gateway`.
 */
export async function prepareLocalAgentSkillMount({
  agentId,
  sessionId,
  presetId,
  skills,
  agentsDataRoot,
  headless = false,
  cwd = process.cwd(),
  baseEnv = process.env
}: {
  agentId: string
  sessionId?: string
  presetId: string | undefined
  skills: readonly AttachedLocalSkillDescriptor[]
  agentsDataRoot?: string
  headless?: boolean
  cwd?: string
  baseEnv?: Readonly<Record<string, string | undefined>>
}): Promise<LocalAgentSkillMountResult> {
  if (skills.length === 0) return { mode: 'none' }
  const mode = presetId ? getLocalAgentPreset(presetId)?.skillMount?.mode : undefined
  const adapter = mode ? SKILL_MOUNT_ADAPTERS[mode] : undefined
  if (!adapter) return { mode: 'fallback', reason: 'gateway-skills-provider' }

  const dataRoot = agentsDataRoot ?? application.getPath('feature.agents.data')
  const baseDir = path.join(agentDataDirectoryPath(dataRoot, agentId), 'skill-mounts')
  const mountRoot = sessionId ? path.join(baseDir, hashSessionSkillMountDir(sessionId)) : baseDir
  const host = createSessionSkillMountHost(mountRoot)
  try {
    const result = await adapter.prepareSkillMount(
      {
        skills,
        baseEnv,
        cwd,
        homeDir: os.homedir(),
        platform: process.platform,
        headless,
        digest: computeMountedSkillsDigest(skills)
      },
      host
    )
    if (result.kind === 'claude-plugin') return { mode: 'claude-plugin', pluginPath: result.pluginPath }
    return { mode: 'fallback', reason: result.kind === 'mcp-gateway' ? (result.reason ?? 'mcp-gateway') : result.kind }
  } catch (error) {
    if (isSymlinkPermissionError(error)) {
      logger.warn('Falling back to gateway skills provider due to symlink permissions', { agentId, presetId, error })
      return { mode: 'fallback', reason: 'symlink-permission' }
    }
    logger.warn('Falling back to gateway skills provider after native skill mount failure', {
      agentId,
      presetId,
      error
    })
    return { mode: 'fallback', reason: 'mount-error' }
  }
}

async function removeMountEntry(target: string): Promise<void> {
  let stat
  try {
    stat = await fs.lstat(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    await fs.unlink(target)
    return
  }
  await unlinkNestedSymlinks(target)
  await fs.rm(target, { recursive: true, force: true })
}

/** Remove the symlink-safe skill-mount snapshot directory for a deleted session. */
export async function removeSessionSkillMounts(
  agentId: string,
  sessionId: string,
  agentsDataRoot?: string
): Promise<void> {
  const dataRoot = agentsDataRoot ?? application.getPath('feature.agents.data')
  const sessionDir = path.join(
    agentDataDirectoryPath(dataRoot, agentId),
    'skill-mounts',
    hashSessionSkillMountDir(sessionId)
  )
  await removeMountEntry(sessionDir)
}

/** Sweep `skill-mounts/<sessionHash>` directories whose session ID is no longer active. */
export async function sweepOrphanSkillMounts(
  agentsDataRoot: string,
  agentId: string,
  activeSessionIds: readonly string[],
  options?: OrphanSessionReclaimOptions
): Promise<number> {
  const mountsDir = path.join(agentDataDirectoryPath(agentsDataRoot, agentId), 'skill-mounts')
  let entries: string[]
  try {
    entries = await fs.readdir(mountsDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
  const activeHashes = new Set(activeSessionIds.map(hashSessionSkillMountDir))
  let removed = 0
  for (const name of entries) {
    if (!/^[a-f0-9]{16}$/.test(name)) continue
    if (activeHashes.has(name)) continue
    const entryPath = path.join(mountsDir, name)
    if (options) {
      const mtimeMs = await newestMtimeMs(entryPath)
      if (mtimeMs === null || options.now - mtimeMs <= options.freshnessGateMs) continue
    }
    await removeMountEntry(entryPath)
    removed += 1
  }
  return removed
}

/** Build a compact system-prompt appendix directing a local Agent to read attached skills via `cherry_studio`. */
export function buildLocalAgentSkillPromptAppendix(skills: readonly AttachedLocalSkillDescriptor[]): string {
  return buildAttachedSkillPromptAppendix(skills, { mode: 'mcp-gateway' })
}

/** List Cherry-attached skills as offline `/skill:<folderName>` commands for a local Agent. */
export async function listCustomLocalAgentSkillCommands(
  agentId: string,
  options?: SessionSkillOptions
): Promise<RuntimeSkillCommand[]> {
  const skills = await resolveCustomLocalAgentSkills(agentId, options)
  const seen = new Set<string>()
  const commands: RuntimeSkillCommand[] = []
  for (const skill of skills) {
    const skillMdPath = await findSkillMdPath(skill.directory)
    if (!skillMdPath) continue
    const command = skillCommand({
      name: skill.folderName,
      description: skill.description,
      filePath: skillMdPath
    })
    if (!command || seen.has(command.name)) continue
    seen.add(command.name)
    commands.push(command)
  }
  return commands
}

/** Expand `/skill:<folderName>` slash commands and composer skill chips for Cherry-attached local Agent skills. */
export async function expandCustomLocalSkillPrompt(
  message: AgentSessionMessageEntity,
  attachedSkills: readonly AttachedLocalSkillDescriptor[] | undefined,
  useSkillBridge: boolean
): Promise<AgentSessionMessageEntity> {
  if (!attachedSkills?.length || message.delivery || !message.data.parts?.length) return message

  const byFolderName = new Map(attachedSkills.map((skill) => [skill.folderName, skill]))
  const formatForSkill = async (skill: AttachedLocalSkillDescriptor, args: string): Promise<string | undefined> => {
    if (useSkillBridge) return buildGatewaySkillCommandPrompt(skill.folderName, args)
    const skillMdPath = await findSkillMdPath(skill.directory)
    return skillMdPath ? buildSkillCommandPrompt(skillMdPath, args) : undefined
  }

  let current = message
  const first = current.data.parts?.find((part) => part.type === 'text')
  const invocation = first && parseAgentSlashCommand(first.text)
  if (invocation && isAgentSkillName(invocation.name)) {
    const skill = byFolderName.get(invocation.name.slice('skill:'.length))
    const expanded = skill ? await formatForSkill(skill, invocation.args) : undefined
    if (expanded && first && current.data.parts) {
      current = {
        ...current,
        data: {
          ...current.data,
          parts: current.data.parts.map((part) => (part === first ? { ...first, text: expanded } : part))
        }
      }
    }
  }

  return expandComposerSkillChips(
    current,
    async () => async (folderName) => {
      const skill = byFolderName.get(folderName)
      if (!skill) return undefined
      if (useSkillBridge) return skill.folderName
      return (await findSkillMdPath(skill.directory)) ?? undefined
    },
    (descriptor) =>
      useSkillBridge ? buildGatewaySkillCommandPrompt(descriptor, '') : buildSkillCommandPrompt(descriptor, '')
  )
}
