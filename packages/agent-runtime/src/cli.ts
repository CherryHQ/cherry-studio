import type { RuntimeAccountResult, RuntimeLoginRequest } from './account'
import type { PermissionModeCatalog } from './permissionMode'

export type {
  McpResumeBehavior,
  McpToolsListChanged,
  McpTransport,
  RefusedRuntimeOptions,
  ResumedRuntimeOptions,
  ResumeOptionSemantics,
  RuntimeCapabilities,
  RuntimeSessionOptionKey
} from './capabilities'

export interface RuntimeAccountDeclaration {
  readonly canReadAccount?: true
  readonly methods?: readonly RuntimeLoginMethod[]
}

export type RuntimeLoginMethod = { id: string; type: 'agent'; name: string } & (
  | { form: 'browser'; clearEnv?: readonly string[] }
  | { form: 'api-key'; apiKey: string }
)

export interface CliAuthOption {
  id: string
  nameKey: string
  hintKey?: string
  kind: 'browser' | 'api-key' | 'terminal'
  args: readonly string[]
  autoOpenUrl?: boolean
  recommended?: boolean
}

export interface CliLoginDeclaration {
  cliLogin?: readonly CliAuthOption[]
  providerLogin?: { id: string; args: readonly string[]; suggestions: readonly string[] }
}

export interface CliAuthCommandSpec {
  args: string[]
  stdin?: string
  autoOpenUrl?: boolean
}

export function planCliLogin(
  declaration: CliLoginDeclaration | undefined,
  { methodId, secret, provider }: RuntimeLoginRequest
): CliAuthCommandSpec | undefined {
  const method = declaration?.cliLogin?.find((option) => option.id === methodId)
  if (method) {
    if (method.kind === 'terminal') return undefined
    if (method.kind === 'api-key') {
      const apiKey = secret?.trim()
      if (!apiKey) throw new Error('API key is required')
      return { args: [...method.args], stdin: apiKey + '\n' }
    }
    return { args: [...method.args], ...(method.autoOpenUrl && { autoOpenUrl: true }) }
  }
  if (declaration?.providerLogin?.id === methodId) {
    const providerId = provider?.trim()
    if (!providerId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(providerId))
      throw new Error('Valid provider ID is required')
    return { args: [...declaration.providerLogin.args, providerId], autoOpenUrl: true }
  }
  return undefined
}

export interface CliComponent {
  readonly executable: string
  readonly npmPackage?: string
}

export type CliEndpointType =
  | 'anthropic-messages'
  | 'openai-chat-completions'
  | 'openai-responses'
  | 'google-generate-content'

export type CliProviderPolicy =
  | 'endpoints'
  | 'gemini-with-aggregators'
  | 'openclaw-gateway'
  | 'deepseek-direct'
  | 'none'

export interface CliModelSupport {
  readonly endpoints: readonly CliEndpointType[]
  readonly providerPolicy?: CliProviderPolicy
  readonly gatewayRoutableOnly?: boolean
}

export type CliLaunchBinding =
  | { kind: 'claude-settings' }
  | { kind: 'codex-overrides' }
  | { kind: 'config-content'; variable: string }
  | { kind: 'environment' }
  | { kind: 'overlay-home'; variable: string }

export type CliSkillMountMode = 'mcp-gateway' | 'native-plugin' | 'config-content' | 'overlay-home' | 'none'

export interface CliSkillMountCapability {
  /** Prefer mcp-gateway by default; declare a native mode only when it provides clear incremental value. */
  readonly mode: CliSkillMountMode
  /** Whether this skill mount strategy isolates sessions from shared/warm process pools. */
  readonly isolatesProcessPool?: boolean
}

export interface CliMcpToolDiscoveryCapability {
  /** True when the CLI natively defers and searches MCP tools on the client side (e.g. Claude Code, Qwen Code). */
  readonly nativeToolSearch?: boolean
  /** True when the CLI natively wraps MCP tools inside its own Code Mode sandbox (e.g. OpenCode `execute`). */
  readonly nativeCodemode?: boolean
}

export interface CliPresetInfo {
  id: string
  name: string
  helpUrl: string
  account?: RuntimeAccountDeclaration
  credentialScope?: 'provider'
  retired?: true
  subscriptionUsage?: true
  defaultMode?: PermissionModeCatalog
  modeForLaunch?: (env: Readonly<Record<string, string>>) => PermissionModeCatalog
  /** Skill mounting strategy declared by the harness package (defaults to `mcp-gateway` or `none`). */
  skillMount?: CliSkillMountCapability
  /** Measured native MCP tool discovery / Code Mode capability declared by the harness package. */
  mcpToolDiscovery?: CliMcpToolDiscoveryCapability
  /** False when the harness explicitly rejects per-session MCP injection (e.g. OpenClaw). */
  supportsSessionMcp?: boolean
  /** False when the runtime does not accept per-turn environment variable overrides (e.g. Cursor). */
  supportsTurnEnvVars?: boolean
}

export interface CliModelConfig<Target extends string = string> {
  target: Target
  overrides: readonly string[] | ((platform: string) => readonly string[])
  tool?: string
  field?: string
  nativeSelection?: 'agent'
}

export interface CliPresetOptions<Target extends string = string> extends CliComponent, CliLoginDeclaration {
  legacyCliId?: string
  placeholderTitle?: RegExp
  terminalArgs?: readonly string[]
  aliases?: readonly string[]
  managedPackage?: string
  nativeCliInstall?: true
  loginArgs?: readonly string[]
  credentialEnvironment?: readonly string[]
  accountProbe?: CliAccountProbe
  terminalCli?: { executable: string; npmPackage?: string; requiredForChat?: true }
  terminalUsesInstalledCli?: true
  args: readonly string[]
  env?: Readonly<Record<string, string>>
  modelConfig?: CliModelConfig<Target>
  modelSupport?: CliModelSupport
  launchBinding?: CliLaunchBinding
  modelDependencies?: readonly string[]
  windowsShell?: { variable: string; allowSh: boolean }
  requiredRuntime?: { executable: 'bun'; minimumVersion: string }
  /** Extra environment variables applied when isolating a headless/unattended run from project config. */
  isolateProjectConfigEnv?: Readonly<Record<string, string>>
}

export type RuntimePreset<Protocol extends string> = CliPresetInfo & { protocol: Protocol }

export type CliPreset<Protocol extends string, Target extends string = string> = RuntimePreset<Protocol> &
  CliPresetOptions<Target>

export interface CliAccountProbe {
  readonly args: readonly string[]
  readonly stdin?: string
  readonly signedOutExitCode?: number
  parse(output: string, env: Readonly<Record<string, string>>): RuntimeAccountResult
}

export function parseBooleanLoginStatus(output: string, field: string): RuntimeAccountResult {
  try {
    const result: unknown = JSON.parse(output)
    if (result && typeof result === 'object') {
      const value: unknown = Reflect.get(result, field)
      if (typeof value === 'boolean') return { status: value ? 'signed-in' : 'signed-out' }
    }
  } catch {
    return { status: 'unknown' }
  }
  return { status: 'unknown' }
}

export interface InstalledCli<Component extends string = string, Source extends string = string> {
  readonly componentId: Component
  readonly path: string
  readonly source: Source
  readonly version?: string
}

export type CliInstallPlan =
  | { manager: 'npm' | 'uv'; package: string; args: string[] }
  | { manager: 'binary'; version: string; archive: string; cmd: string; sha256?: string }
  | { manager: 'script'; command: string; args: string[] }
export interface CliSelfUpgradeContext {
  readonly executablePath: string
  readonly realPath: string
  readonly homeDir: string
  readonly env: Readonly<Record<string, string>>
  readonly platform: NodeJS.Platform
}

export interface CliSelfUpgrade {
  readonly executable: string
  matchesInstallation(context: CliSelfUpgradeContext): boolean
  readonly probe?: readonly string[]
  accepts?(helpOutput: string): boolean
  args(targetVersion?: string): readonly string[]
  readonly fallbackArgs?: readonly string[]
}

export interface CliInstaller {
  executable: string
  script(platform: string, version?: string): Extract<CliInstallPlan, { manager: 'script' }> | undefined
  upgrade?: Omit<CliSelfUpgrade, 'executable'>
  removal:
    | {
        kind: 'command'
        probe: string[]
        accepts(help: string): boolean
        args: string[]
        fallback: { manager: 'uv'; package: string }
      }
    | { kind: 'file'; identity: RegExp }
}

export {
  AGENT_PERMISSION_MODES,
  hasPermissionModeChoices,
  isAgentFullAccessMode,
  requiresPermissionConfirmation,
  selectedPermissionMode,
  type AgentPermissionMode,
  type PermissionModeApplication,
  type PermissionModeCatalog,
  type PermissionModeChoice
} from './permissionMode'

export interface JsonModelProfile<Target extends string = string> {
  format: 'json'
  target: Target
  readModel(document: Record<string, unknown>): string | undefined
  writeModel(
    document: Record<string, unknown>,
    model: string | undefined,
    invalidModel: () => never
  ): [string[], string | undefined][]
}

export interface TomlModelProfile<Target extends string = string> {
  format: 'toml'
  target: Target
  readModel(document: Record<string, unknown>): string | undefined
  writeModel(document: Record<string, unknown>, model: string | undefined): void
}

export function tomlModelField<Target extends string>(target: Target, key: string): TomlModelProfile<Target> {
  return {
    format: 'toml',
    target,
    readModel: (doc) => (typeof doc[key] === 'string' ? doc[key] : undefined),
    writeModel(doc, model) {
      if (model === undefined) delete doc[key]
      else doc[key] = model
    }
  }
}

export function cliConfigRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}
