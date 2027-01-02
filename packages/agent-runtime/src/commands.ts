import type { InputId } from './contracts'

export interface RuntimeCommand {
  /** Command name without its leading slash. */
  name: string
  description: string
  argumentHint: string
  /** This command invokes a Skill in the runtime's catalog. */
  skill?: true
  builtin?: boolean
  /** Send the command as a regular message when it includes input. */
  argsAsMessage?: true
  /** Always send the command as a regular user message, even without arguments. */
  submitAsMessage?: true
  aliases?: readonly string[]
  subcommands?: readonly string[]
  /** The harness provides native goal snapshots for this /goal command. */
  goalStatus?: true
  /** Require the session to be idle before executing this command. */
  requiresIdle?: true
}

export interface RuntimeCommandCatalog<OfflineInput = never> {
  builtinCommands?: readonly RuntimeCommand[]
  liveCatalog?: 'push' | 'query'
  listOffline?(input: OfflineInput): Promise<RuntimeSkillCommand[]>
}

export interface RuntimeCommandInvocation {
  name: string
  args: string
  inputId: InputId
}

export interface RuntimeSkillCommand extends RuntimeCommand {
  skill: true
  skillPath: string
}

export function formatRuntimeCommand({ name, args }: Pick<RuntimeCommandInvocation, 'name' | 'args'>): string {
  return args ? `/${name} ${args}` : `/${name}`
}

export function skillCommand({
  name,
  description,
  filePath
}: {
  name: string
  description: string
  filePath: string
}): RuntimeSkillCommand | undefined {
  if (!/^[\w-]+$/.test(name)) return
  return { name: `skill:${name}`, description, argumentHint: '', builtin: false, skill: true, skillPath: filePath }
}

export function buildSkillCommandPrompt(descriptorPath: string, args: string): string {
  const instruction = `Read the Skill instructions at ${JSON.stringify(descriptorPath)} and use them for this request. Resolve any relative Skill files from the directory containing those instructions.`
  return args ? `${instruction}\n\n${args}` : instruction
}

export interface AttachedSkillDescriptor {
  readonly id: string
  readonly name: string
  readonly folderName: string
  readonly description: string
  readonly directory: string
}

export type AttachedSkillPromptMode = 'mcp-gateway' | 'native'

/** Build a compact `<attached_skills>` system-prompt appendix for Cherry-attached local Agent skills. */
export function buildAttachedSkillPromptAppendix(
  skills: readonly AttachedSkillDescriptor[],
  options: { readonly mode?: AttachedSkillPromptMode; readonly gatewayServerName?: string } = {}
): string {
  if (skills.length === 0) return ''
  const mode = options.mode ?? 'mcp-gateway'
  const gatewayServer = options.gatewayServerName ?? 'cherry_studio'
  const lines = skills.map((skill) => {
    const desc = skill.description.trim()
    return desc
      ? `- **${skill.name}** (\`${skill.folderName}\`): ${desc}`
      : `- **${skill.name}** (\`${skill.folderName}\`)`
  })
  const guidance =
    mode === 'native'
      ? 'When a task matches a skill, invoke its native skill entry or read its instructions before proceeding:'
      : `When a task matches a skill, call the \`${gatewayServer}\` MCP server (\`skills__read_skill\` and, if needed, \`skills__read_skill_file\`) to load its instructions and supporting files before proceeding:`
  return [
    '<attached_skills>',
    'The following Cherry Studio skills are attached to this Agent profile.',
    guidance,
    ...lines,
    '</attached_skills>'
  ].join('\n')
}

/** Build the user-prompt instruction for invoking an attached skill via the MCP gateway. */
export function buildGatewaySkillCommandPrompt(
  folderName: string,
  args: string,
  gatewayServerName = 'cherry_studio'
): string {
  const instruction = `Use the \`${gatewayServerName}\` MCP server (\`skills__read_skill\` with name ${JSON.stringify(folderName)}, and \`skills__read_skill_file\` if needed) to load the Skill instructions and follow them for this request.`
  return args ? `${instruction}\n\n${args}` : instruction
}

/** Extract trimmed text from a runtime `systemPrompt` string or `{ mode, text }` union. */
export function extractSystemPromptText(
  systemPrompt: string | { mode: 'append' | 'override'; text: string } | undefined
): string | undefined {
  const raw = typeof systemPrompt === 'string' ? systemPrompt : systemPrompt?.text
  const trimmed = raw?.trim()
  return trimmed || undefined
}

/** Expand a `/skill:<folderName>` prompt prefix using either gateway MCP or native file instructions. */
export function expandAttachedSkillPrompt(
  text: string,
  skills: readonly AttachedSkillDescriptor[],
  options: {
    readonly mode?: AttachedSkillPromptMode
    readonly gatewayServerName?: string
    readonly resolveNativeSkillMdPath?: (skill: AttachedSkillDescriptor) => string | undefined
  } = {}
): string | undefined {
  if (skills.length === 0) return undefined
  const trimmed = text.trim()
  if (!trimmed.startsWith('/skill:')) return undefined
  const spaceIdx = trimmed.search(/\s/)
  const commandName = spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)
  const args = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx).trim()
  const folderName = commandName.slice('skill:'.length)
  if (!/^[\w-]+$/.test(folderName)) return undefined
  const skill = skills.find((entry) => entry.folderName === folderName)
  if (!skill) return undefined
  if ((options.mode ?? 'mcp-gateway') === 'mcp-gateway') {
    return buildGatewaySkillCommandPrompt(skill.folderName, args, options.gatewayServerName)
  }
  const skillMdPath = options.resolveNativeSkillMdPath?.(skill)
  return skillMdPath ? buildSkillCommandPrompt(skillMdPath, args) : undefined
}
