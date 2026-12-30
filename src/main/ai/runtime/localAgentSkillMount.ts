import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { parse as parseJsonc, type ParseError } from 'jsonc-parser'

import { application } from '@application'
import { buildSkillCommandPrompt, skillCommand, type RuntimeSkillCommand } from '@cherrystudio/agent-runtime'
import { loggerService } from '@logger'
import {
  agentDataDirectoryPath,
  assertAgentStoragePath,
  ensureAgentStorageDirectory
} from '@main/ai/agents/agentDataDirectory'
import type { AttachedLocalSkillDescriptor } from '@main/ai/mcp/servers/localAgentSkillsServer'
import type { OverlayLink } from '@main/ai/runtime/cli/launchOverlay'
import { skillService } from '@main/ai/skills/SkillService'
import { getEnvironmentValue } from '@main/utils/env'
import { isSameOrInside } from '@main/utils/file'
import { findSkillMdPath } from '@main/utils/markdownParser'
import { isAgentSkillName, parseAgentSlashCommand } from '@shared/ai/agentSessionSlashCommands'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'

import { expandComposerSkillChips } from './skillCommands'

const logger = loggerService.withContext('LocalAgentSkillMount')

/** Upward project discovery from an app-owned session would pick up the shared Agents/.claude/skills mirror. */
export function isLocalAgentSystemWorkspace(cwd: string): boolean {
  return isSameOrInside(cwd, application.getPath('feature.agents.system_workspaces'))
}

export type LocalAgentSkillMountSpec =
  | { readonly kind: 'claude-plugin' }
  | { readonly kind: 'config-content'; readonly envVar: string }
  | {
      readonly kind: 'home-overlay'
      readonly envVar: string
      readonly defaultHomeSegments: readonly string[]
      readonly windowsLocalAppDataSegments?: readonly string[]
      readonly skillsSubdir: string
      readonly fallbackWhenNonDefaultEnv?: {
        readonly envVars: readonly string[]
        readonly defaultValue?: string
        readonly reason: string
      }
      readonly parentConfigDirEnv?: {
        readonly envVar: string
        readonly childSegments: readonly string[]
      }
    }

const LOCAL_AGENT_SKILL_MOUNT_SPECS: Readonly<Record<string, LocalAgentSkillMountSpec>> = Object.freeze({
  claude: { kind: 'claude-plugin' },
  codex: { kind: 'home-overlay', envVar: 'CODEX_HOME', defaultHomeSegments: ['.codex'], skillsSubdir: 'skills' },
  opencode: { kind: 'config-content', envVar: 'OPENCODE_CONFIG_CONTENT' },
  kilo: { kind: 'config-content', envVar: 'KILO_CONFIG_CONTENT' },
  copilot: { kind: 'home-overlay', envVar: 'COPILOT_HOME', defaultHomeSegments: ['.copilot'], skillsSubdir: 'skills' },
  kimi: {
    kind: 'home-overlay',
    envVar: 'KIMI_CODE_HOME',
    defaultHomeSegments: ['.kimi-code'],
    skillsSubdir: 'skills'
  },
  qwen: { kind: 'home-overlay', envVar: 'QWEN_HOME', defaultHomeSegments: ['.qwen'], skillsSubdir: 'skills' },
  'pi-acp': {
    kind: 'home-overlay',
    envVar: 'PI_CODING_AGENT_DIR',
    defaultHomeSegments: ['.pi', 'agent'],
    skillsSubdir: 'skills'
  },
  omp: {
    kind: 'home-overlay',
    envVar: 'PI_CODING_AGENT_DIR',
    defaultHomeSegments: ['.omp', 'agent'],
    skillsSubdir: 'skills',
    fallbackWhenNonDefaultEnv: {
      envVars: ['OMP_PROFILE', 'PI_PROFILE'],
      defaultValue: 'default',
      reason: 'omp-named-profile'
    },
    parentConfigDirEnv: {
      envVar: 'PI_CONFIG_DIR',
      childSegments: ['agent']
    }
  },
  hermes: {
    kind: 'home-overlay',
    envVar: 'HERMES_HOME',
    defaultHomeSegments: ['.hermes'],
    windowsLocalAppDataSegments: ['hermes'],
    skillsSubdir: 'skills'
  },
  'codebuddy-code': {
    kind: 'home-overlay',
    envVar: 'CODEBUDDY_CONFIG_DIR',
    defaultHomeSegments: ['.codebuddy'],
    skillsSubdir: 'skills'
  },
  'mistral-vibe': {
    kind: 'home-overlay',
    envVar: 'VIBE_HOME',
    defaultHomeSegments: ['.vibe'],
    skillsSubdir: 'skills'
  },
  zcode: { kind: 'home-overlay', envVar: 'ZCODE_HOME', defaultHomeSegments: ['.zcode'], skillsSubdir: 'skills' },
  'grok-build': { kind: 'home-overlay', envVar: 'GROK_HOME', defaultHomeSegments: ['.grok'], skillsSubdir: 'skills' }
})

export function getLocalAgentSkillMountSpec(presetId: string | undefined): LocalAgentSkillMountSpec | undefined {
  return presetId ? LOCAL_AGENT_SKILL_MOUNT_SPECS[presetId] : undefined
}

export type LocalAgentSkillMountResult =
  | { mode: 'none' }
  | { mode: 'claude-plugin'; pluginPath: string }
  | { mode: 'config-content'; envOverrides: Record<string, string>; skillsDir: string }
  | { mode: 'home-overlay'; envVar: string; realHome: string; links: OverlayLink[] }
  | { mode: 'fallback'; reason: string }

/** Use the CLI's temporary view in the transcript so a detached task cannot reuse an install path. */
export function mountedSkillsDirectory(
  mount?: LocalAgentSkillMountResult,
  env?: NodeJS.ProcessEnv
): string | undefined {
  if (mount?.mode === 'claude-plugin') return path.join(mount.pluginPath, 'skills')
  if (mount?.mode === 'config-content') return mount.skillsDir
  if (mount?.mode !== 'home-overlay' || !env || !mount.links.length) return
  const home = getEnvironmentValue(env, mount.envVar)
  if (!home || home === mount.realHome) return
  return path.join(home, path.dirname(mount.links[0].relativePath))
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

export function computeMountedSkillsDigest(skills: readonly AttachedLocalSkillDescriptor[]): string {
  const canonical = skills
    .map((skill) => `${skill.folderName}\0${path.resolve(skill.directory)}`)
    .sort()
    .join('\n')
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

export function localAgentSkillMountRoot(
  agentId: string,
  dataRoot = application.getPath('feature.agents.data')
): string {
  return path.join(agentDataDirectoryPath(dataRoot, agentId), 'skill-mounts')
}

async function retireSharedSkillLinks(mounts: string): Promise<void> {
  // Previous builds used one directory per digest, shared by every task. Only unlink the old mounts.
  for (const entry of await fs.readdir(mounts, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^(claude|config)-[a-f0-9]{16}$/.test(entry.name)) continue
    const dir = path.join(mounts, entry.name, entry.name.startsWith('claude-') ? 'skills' : '')
    if (!existsSync(dir) || !(await fs.lstat(dir)).isDirectory()) continue
    for (const link of await fs.readdir(dir, { withFileTypes: true })) {
      if (link.isSymbolicLink()) await fs.rm(path.join(dir, link.name), { force: true })
    }
  }
}

async function prepareSessionMountDirectory(
  dataRoot: string,
  agentId: string,
  sessionId: string,
  kind: 'claude' | 'config',
  skills: readonly AttachedLocalSkillDescriptor[]
): Promise<string | undefined> {
  // A resumed CLI can remember old file paths. Only retire snapshots owned by this task.
  const scope = createHash('sha256').update(sessionId).digest('hex').slice(0, 16)
  const mounts = localAgentSkillMountRoot(agentId, dataRoot)
  const root = path.join(mounts, scope)
  if (!skills.length) {
    if (!existsSync(mounts)) return
    await assertAgentStoragePath(dataRoot, root)
  } else {
    await ensureAgentStorageDirectory(dataRoot, root)
  }
  await retireSharedSkillLinks(mounts)
  const name = `${kind}-${computeMountedSkillsDigest(skills)}`
  await pruneManagedEntries(root, new Set(skills.length ? [name] : []))
  return skills.length ? path.join(root, name) : undefined
}

/** Resolve all globally-enabled and agent-enabled Cherry skills for a custom local Agent. */
export async function resolveCustomLocalAgentSkills(agentId: string): Promise<AttachedLocalSkillDescriptor[]> {
  const skills = await skillService.list({ agentId })
  return skills
    .filter((skill) => skill.isEnabled)
    .map((skill) => ({
      id: skill.id,
      name: skill.name,
      folderName: skill.folderName,
      description: skill.description ?? '',
      directory: skillService.getInstalledSkillDirectory(skill)
    }))
}

/** Stage native skill mounts (Claude plugin or declarative launch-overlay links) or fall back to the MCP skills bridge. */
export async function prepareLocalAgentSkillMount({
  agentId,
  sessionId,
  presetId,
  baseEnv,
  skills,
  agentsDataRoot,
  cwd,
  headless,
  homeDir,
  platform = process.platform
}: {
  agentId: string
  sessionId: string
  presetId: string | undefined
  baseEnv: Readonly<Record<string, string | undefined>>
  skills: readonly AttachedLocalSkillDescriptor[]
  agentsDataRoot?: string
  cwd?: string
  headless?: boolean
  homeDir?: string
  platform?: NodeJS.Platform
}): Promise<LocalAgentSkillMountResult> {
  const spec = getLocalAgentSkillMountSpec(presetId)
  if (skills.length === 0 && spec?.kind !== 'claude-plugin' && spec?.kind !== 'config-content') return { mode: 'none' }
  if (!spec) return { mode: 'fallback', reason: 'no-native-mount-spec' }

  const dataRoot = agentsDataRoot ?? application.getPath('feature.agents.data')
  const resolvedHomeDir = homeDir ?? application.getPath('sys.home')
  try {
    if (spec.kind === 'claude-plugin') {
      let pluginSkills = skills
      if (!headless) {
        const claudeConfigDir = getEnvironmentValue(baseEnv, 'CLAUDE_CONFIG_DIR')?.trim()
        const nativeDirs = [
          path.join(claudeConfigDir || path.join(resolvedHomeDir, '.claude'), 'skills'),
          path.join(resolvedHomeDir, '.agents', 'skills'),
          ...(cwd && !isLocalAgentSystemWorkspace(cwd)
            ? [path.join(cwd, '.claude', 'skills'), path.join(cwd, '.agents', 'skills')]
            : [])
        ]
        const filtered: AttachedLocalSkillDescriptor[] = []
        for (const skill of skills) {
          let existsNatively = false
          for (const nativeDir of nativeDirs) {
            if (await findSkillMdPath(path.join(nativeDir, skill.folderName))) {
              existsNatively = true
              break
            }
          }
          if (!existsNatively) filtered.push(skill)
        }
        pluginSkills = filtered
      }
      const pluginPath = await prepareSessionMountDirectory(dataRoot, agentId, sessionId, 'claude', pluginSkills)
      if (!pluginPath) return { mode: 'none' }
      const manifestDir = path.join(pluginPath, '.claude-plugin')
      const skillsDir = path.join(pluginPath, 'skills')
      await fs.mkdir(manifestDir, { recursive: true })
      await fs.mkdir(skillsDir, { recursive: true })
      await fs.writeFile(
        path.join(manifestDir, 'plugin.json'),
        `${JSON.stringify({ name: 'cherry-agent-skills' }, null, 2)}\n`,
        'utf8'
      )
      const keep = new Set<string>()
      for (const skill of pluginSkills) {
        keep.add(skill.folderName)
        await ensureSymlink(skill.directory, path.join(skillsDir, skill.folderName), true)
      }
      await pruneManagedEntries(skillsDir, keep)
      return { mode: 'claude-plugin', pluginPath }
    }

    if (spec.kind === 'config-content') {
      const skillsDir = await prepareSessionMountDirectory(dataRoot, agentId, sessionId, 'config', skills)
      if (!skillsDir) return { mode: 'none' }
      let existing: Record<string, unknown> = {}
      const raw = getEnvironmentValue(baseEnv, spec.envVar)?.trim()
      if (raw) {
        const errors: ParseError[] = []
        const parsed: unknown = parseJsonc(raw, errors, { allowTrailingComma: true })
        if (errors.length > 0 || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          logger.warn('Falling back to MCP skills bridge due to invalid existing config content', {
            agentId,
            presetId,
            envVar: spec.envVar
          })
          return { mode: 'fallback', reason: 'invalid-existing-config-content' }
        }
        existing = parsed as Record<string, unknown>
      }

      let nextSkills: unknown
      if (existing.skills === undefined) {
        nextSkills = { paths: [skillsDir] }
      } else if (Array.isArray(existing.skills)) {
        if (!existing.skills.every((item) => typeof item === 'string')) {
          return { mode: 'fallback', reason: 'invalid-existing-config-content' }
        }
        nextSkills = existing.skills.includes(skillsDir) ? existing.skills : [...existing.skills, skillsDir]
      } else if (existing.skills && typeof existing.skills === 'object') {
        const skillsObj = existing.skills as Record<string, unknown>
        let prevPaths: string[] = []
        if (skillsObj.paths !== undefined) {
          if (!Array.isArray(skillsObj.paths) || !skillsObj.paths.every((item) => typeof item === 'string')) {
            return { mode: 'fallback', reason: 'invalid-existing-config-content' }
          }
          prevPaths = skillsObj.paths
        }
        nextSkills = {
          ...skillsObj,
          paths: prevPaths.includes(skillsDir) ? prevPaths : [...prevPaths, skillsDir]
        }
      } else {
        return { mode: 'fallback', reason: 'invalid-existing-config-content' }
      }

      await fs.mkdir(skillsDir, { recursive: true })
      const keep = new Set<string>()
      for (const skill of skills) {
        keep.add(skill.folderName)
        await ensureSymlink(skill.directory, path.join(skillsDir, skill.folderName), true)
      }
      await pruneManagedEntries(skillsDir, keep)

      return {
        mode: 'config-content',
        envOverrides: { [spec.envVar]: JSON.stringify({ ...existing, skills: nextSkills }) },
        skillsDir
      }
    }

    if (spec.fallbackWhenNonDefaultEnv) {
      const { envVars, defaultValue = 'default', reason } = spec.fallbackWhenNonDefaultEnv
      const configuredValue = envVars.map((key) => getEnvironmentValue(baseEnv, key)?.trim()).find(Boolean)
      if (configuredValue && configuredValue !== defaultValue) {
        return { mode: 'fallback', reason }
      }
    }

    const envHome = getEnvironmentValue(baseEnv, spec.envVar)?.trim()
    const parentConfigDir = spec.parentConfigDirEnv
      ? getEnvironmentValue(baseEnv, spec.parentConfigDirEnv.envVar)?.trim()
      : undefined
    let realHome: string
    if (envHome) {
      realHome = envHome
    } else if (spec.parentConfigDirEnv && parentConfigDir) {
      realHome = path.join(path.resolve(resolvedHomeDir, parentConfigDir), ...spec.parentConfigDirEnv.childSegments)
    } else if (platform === 'win32' && spec.windowsLocalAppDataSegments) {
      realHome = path.join(
        getEnvironmentValue(baseEnv, 'LOCALAPPDATA')?.trim() || path.join(resolvedHomeDir, 'AppData', 'Local'),
        ...spec.windowsLocalAppDataSegments
      )
    } else {
      realHome = path.join(resolvedHomeDir, ...spec.defaultHomeSegments)
    }

    const links: OverlayLink[] = []
    for (const skill of skills) {
      const stat = await fs.stat(skill.directory)
      if (!stat.isDirectory()) throw new Error(`Skill directory is not a directory: ${skill.directory}`)
      links.push({
        relativePath: path.join(spec.skillsSubdir, skill.folderName),
        targetPath: skill.directory,
        directory: true
      })
    }

    return { mode: 'home-overlay', envVar: spec.envVar, realHome, links }
  } catch (error) {
    if (isSymlinkPermissionError(error)) {
      logger.warn('Falling back to MCP skills bridge due to symlink permissions', { agentId, presetId, error })
      return { mode: 'fallback', reason: 'symlink-permission' }
    }
    logger.warn('Falling back to MCP skills bridge after native mount failure', { agentId, presetId, error })
    return { mode: 'fallback', reason: 'mount-error' }
  }
}

/** Build a compact system-prompt appendix directing a local Agent to read attached skills via `cherry_skills`. */
export function buildLocalAgentSkillPromptAppendix(skills: readonly AttachedLocalSkillDescriptor[]): string {
  if (skills.length === 0) return ''
  const lines = skills.map((skill) => {
    const desc = skill.description.trim()
    return desc
      ? `- **${skill.name}** (\`${skill.folderName}\`): ${desc}`
      : `- **${skill.name}** (\`${skill.folderName}\`)`
  })
  return [
    '<attached_skills>',
    'The following Cherry Studio skills are attached to this Agent profile.',
    'When a task matches a skill, call the `cherry_skills` MCP server (`read_skill` and, if needed, `read_skill_file`) to load its instructions and supporting files before proceeding:',
    ...lines,
    '</attached_skills>'
  ].join('\n')
}

function buildCustomLocalSkillBridgePrompt(folderName: string, args: string): string {
  const instruction = `Use the \`cherry_skills\` MCP server (\`read_skill\` with name ${JSON.stringify(folderName)}, and \`read_skill_file\` if needed) to load the Skill instructions and follow them for this request.`
  return args ? `${instruction}\n\n${args}` : instruction
}

/** List Cherry-attached skills as offline `/skill:<folderName>` commands for a custom local Agent. */
export async function listCustomLocalAgentSkillCommands(agentId: string): Promise<RuntimeSkillCommand[]> {
  const skills = await resolveCustomLocalAgentSkills(agentId)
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
  useSkillBridge: boolean,
  mountedDir?: string
): Promise<AgentSessionMessageEntity> {
  if (!attachedSkills?.length || message.delivery || !message.data.parts?.length) return message

  const byFolderName = new Map(attachedSkills.map((skill) => [skill.folderName, skill]))
  const descriptorPath = async (skill: AttachedLocalSkillDescriptor) => {
    // A Claude skill already provided by the native catalog may be omitted from the plugin.
    const mounted = mountedDir && (await findSkillMdPath(path.join(mountedDir, skill.folderName)))
    return mounted || findSkillMdPath(skill.directory)
  }
  const formatForSkill = async (skill: AttachedLocalSkillDescriptor, args: string): Promise<string | undefined> => {
    if (useSkillBridge) return buildCustomLocalSkillBridgePrompt(skill.folderName, args)
    const skillMdPath = await descriptorPath(skill)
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
      return (await descriptorPath(skill)) ?? undefined
    },
    (descriptor) =>
      useSkillBridge ? buildCustomLocalSkillBridgePrompt(descriptor, '') : buildSkillCommandPrompt(descriptor, '')
  )
}
