import * as z from 'zod'

import type { RuntimeEffortControl, RuntimeModelOption } from '@cherrystudio/agent-runtime'
import {
  hasPermissionModeChoices,
  selectedPermissionMode,
  type AgentPermissionMode,
  type PermissionModeApplication,
  type PermissionModeChoice
} from '@cherrystudio/agent-runtime/cli'
import {
  getLocalAgentPreset,
  LOCAL_AGENT_PRESETS,
  type LocalAgentProtocol,
  type LocalCliAgentPreset
} from '@shared/data/presets/localAgents'
import { ModelSchema, UniqueModelIdSchema } from '@shared/data/types/model'

export const LocalAgentBrowserControlModeSchema = z.enum(['inherit', 'readonly', 'disabled'])
export type LocalAgentBrowserControlMode = z.infer<typeof LocalAgentBrowserControlModeSchema>

export {
  getLocalAgentPreset,
  LOCAL_AGENT_PRESETS,
  type LocalAgentPreset,
  type LocalAgentProtocol,
  type LocalCliAgentPreset
} from '@shared/data/presets/localAgents'

export function usesPresetAcpLaunch(config: Pick<LocalAgentConfiguration, 'presetId' | 'executableOverride' | 'args'>) {
  const preset = getLocalAgentPreset(config.presetId)
  return (
    preset?.protocol === 'acp' &&
    config.executableOverride === undefined &&
    (config.args.length === 0 ||
      (config.args.length === preset.args.length && config.args.every((arg, i) => arg === preset.args[i])))
  )
}

export function getLocalAgentProtocol(presetId: string | undefined): LocalAgentProtocol {
  if (presetId === undefined) return 'acp'
  const preset = getLocalAgentPreset(presetId)
  if (!preset) throw new Error('Invalid local agent preset')
  return preset.protocol
}

export const LocalAgentConfigurationSchema = z.strictObject({
  presetId: z.enum(LOCAL_AGENT_PRESETS.map(({ id }) => id)).optional(),
  enabled: z.boolean().default(false),
  executableOverride: z.string().trim().min(1).optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).default({}),
  nativeModel: z.string().min(1).optional(),
  sourceModelId: UniqueModelIdSchema.optional(),
  sourceModelViaGateway: z.boolean().optional(),
  browserControl: LocalAgentBrowserControlModeSchema.optional()
})
export type LocalAgentConfiguration = z.infer<typeof LocalAgentConfigurationSchema>

export const LocalAgentModelSelectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('native-default') }),
  z.strictObject({ kind: z.literal('native'), modelId: z.string().min(1) }),
  z.strictObject({ kind: z.literal('cherry'), modelId: UniqueModelIdSchema })
])
export type LocalAgentModelSelection = z.infer<typeof LocalAgentModelSelectionSchema>

export function getLocalAgentModelSelection(config: LocalAgentConfiguration): LocalAgentModelSelection {
  if (config.sourceModelViaGateway && config.sourceModelId) return { kind: 'cherry', modelId: config.sourceModelId }
  if (config.nativeModel) return { kind: 'native', modelId: config.nativeModel }
  return { kind: 'native-default' }
}

export function localAgentModelConfig(selection: LocalAgentModelSelection) {
  return {
    nativeModel: selection.kind === 'native' ? selection.modelId : undefined,
    sourceModelId: selection.kind === 'cherry' ? selection.modelId : undefined,
    sourceModelViaGateway: selection.kind === 'cherry' ? true : undefined
  }
}

export const LocalAgentAccountSchema = z.strictObject({
  methodId: z.string().min(1),
  service: z.string().min(1).optional(),
  region: z.string().min(1).optional(),
  accountId: z.string().min(1).optional(),
  profileRef: z.string().min(1).optional()
})
export type LocalAgentAccount = z.infer<typeof LocalAgentAccountSchema>

export const LocalAgentRuntimeSchema = LocalAgentConfigurationSchema.extend({
  enabled: LocalAgentConfigurationSchema.shape.enabled.removeDefault(),
  args: LocalAgentConfigurationSchema.shape.args.removeDefault(),
  env: LocalAgentConfigurationSchema.shape.env.removeDefault(),
  providerId: z.string(),
  providerCatalogFingerprint: z.string().optional(),
  account: LocalAgentAccountSchema.optional()
})
export type LocalAgentRuntime = z.infer<typeof LocalAgentRuntimeSchema>

export const StoredLocalAgentConfigurationSchema = LocalAgentConfigurationSchema.refine(
  ({ presetId, executableOverride }) => presetId !== undefined || executableOverride !== undefined,
  { path: ['executableOverride'], error: 'A custom ACP agent requires an executable' }
)

/** Custom third-party executables default to opt-in (`disabled`); built-in presets inherit Browser settings. */
export function resolveLocalAgentBrowserControl(
  config: Pick<LocalAgentConfiguration, 'presetId' | 'browserControl'>
): LocalAgentBrowserControlMode {
  return config.browserControl ?? (config.presetId === undefined ? 'disabled' : 'inherit')
}

export const LocalAgentLaunchSettingsSchema = LocalAgentConfigurationSchema.pick({
  executableOverride: true,
  args: true,
  env: true
})
export type LocalAgentLaunchSettings = z.infer<typeof LocalAgentLaunchSettingsSchema>

export const LOCAL_CLI_AGENT_PRESETS = LOCAL_AGENT_PRESETS.filter((preset) => preset.protocol !== 'cursor')

export const localCliPresetById: ReadonlyMap<string, LocalCliAgentPreset> = new Map(
  LOCAL_CLI_AGENT_PRESETS.map((preset) => [preset.id, preset])
)

const placeholderTitles = LOCAL_CLI_AGENT_PRESETS.flatMap(({ id, placeholderTitle }) =>
  placeholderTitle ? [{ id, pattern: placeholderTitle }] : []
)

/** Resolve the owner only for a matching native title, including when it requires an archive lookup. */
export function isLocalAgentPlaceholderTitle(
  title: string | null | undefined,
  presetId: () => string | undefined
): boolean {
  return !!title && placeholderTitles.some(({ id, pattern }) => pattern.test(title.trim()) && id === presetId())
}

export interface LocalAgentDetection {
  presetId: string
  source: string
  uncertain?: true
  path?: string
  incompatiblePath?: string
  version?: string
  terminalPath?: string
  missingChatExecutable?: string
}

export const LocalAgentAuthMethodSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.enum(['agent', 'terminal']).default('agent'),
  legacy: z.literal(true).optional(),
  description: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional()
})
export type LocalAgentAuthMethod = z.infer<typeof LocalAgentAuthMethodSchema>

export const LocalAgentModelCatalogSchema = z.object({
  subscriptionUsage: z.literal(true).optional(),
  logout: z.literal(true).optional(),
  authMethods: z.array(LocalAgentAuthMethodSchema).optional(),
  models: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      description: z.string().optional(),
      _meta: z.record(z.string(), z.unknown()).optional(),
      registryModel: ModelSchema.pick({ capabilities: true, inputModalities: true })
        .extend({ id: z.string() })
        .optional(),
      effort: z
        .object({
          options: z.array(z.object({ value: z.string(), name: z.string(), description: z.string().optional() })),
          defaultValue: z.string().optional()
        })
        .optional()
    }) satisfies z.ZodType<RuntimeModelOption>
  ),
  activeModel: z.object({ id: z.string(), name: z.string().optional() }).optional()
})
export type LocalAgentModelCatalog = z.infer<typeof LocalAgentModelCatalogSchema>

export const LocalAgentProtocolInfoSchema = z.object({
  protocolVersion: z.number(),
  agent: z.object({ name: z.string(), version: z.string(), title: z.string().optional() }).optional(),
  capabilities: z.record(z.string(), z.unknown()),
  authMethods: z.array(LocalAgentAuthMethodSchema).optional(),
  verified: z.array(z.enum(['handshake', 'session', 'prompt']))
})
export type LocalAgentProtocolInfo = z.infer<typeof LocalAgentProtocolInfoSchema>

export interface LocalAgentSelection {
  id: string
  currentValue: string
  application?: PermissionModeApplication
  nativePermissionNames?: true
  options: Array<PermissionModeChoice & { description?: string }>
}

export const ACP_HOST_PERMISSION_MODE_ID = 'cherry:host-permissions'
export const ACP_NATIVE_PLAN_VALUE = 'cherry:native-plan'
export const ACP_LAUNCH_PERMISSION_ID = 'cherry:launch-permissions'
export const ACP_LAUNCH_BYPASS_VALUE = 'cherry:launch-bypass'
const acpHostPermissionChoices = [
  { value: 'default', name: 'Ask Before Acting', permissionMode: 'default' },
  { value: 'acceptEdits', name: 'Auto-accept Edits', permissionMode: 'acceptEdits' },
  { value: 'bypassPermissions', name: 'Full Access', permissionMode: 'bypassPermissions' }
] as const
export type AcpHostPermissionMode = (typeof acpHostPermissionChoices)[number]['value']

export function getAcpNativePlanModes(mode?: LocalAgentSelection) {
  if (mode?.application !== 'session') return undefined
  const plan = mode.options.find((option) => option.permissionMode === 'plan' && !option.requiresConfirmation)
  const work = mode.options.find((option) => option.permissionMode === 'default' && !option.requiresConfirmation)
  return plan && work ? { configId: mode.id, plan: plan.value, work: work.value } : undefined
}

export function getAcpHostPermissionModeSelection(
  nativeMode?: LocalAgentSelection,
  selected?: AcpHostPermissionMode
): LocalAgentSelection | undefined {
  if (
    hasPermissionModeChoices(nativeMode) &&
    new Set(
      nativeMode?.options.flatMap(({ permissionMode, value }) =>
        permissionMode && permissionMode !== 'plan' ? [nativeMode.nativePermissionNames ? value : permissionMode] : []
      )
    ).size >= 2
  )
    return undefined
  const native = selectedPermissionMode(nativeMode)
  const plan = getAcpNativePlanModes(nativeMode)
  return {
    id: ACP_HOST_PERMISSION_MODE_ID,
    currentValue:
      plan && native === 'plan'
        ? 'plan'
        : (selected ?? (native && isAcpHostPermissionMode(native) ? native : 'default')),
    application: 'session',
    options: plan
      ? [...acpHostPermissionChoices, { value: 'plan', name: 'Plan', permissionMode: 'plan' }]
      : [...acpHostPermissionChoices]
  }
}

export function getAcpLaunchBypassArgs(config: Pick<LocalAgentConfiguration, 'presetId' | 'args'>) {
  const preset = getLocalAgentPreset(config.presetId)
  if (preset?.protocol !== 'acp') return
  if (
    config.args.length &&
    (config.args.length !== preset.args.length || config.args.some((arg, i) => arg !== preset.args[i]))
  )
    return
  return preset.permissionMode?.bypassArgs
}

export function getAcpLaunchPermission(
  base: LocalAgentSelection | undefined,
  enabled: boolean
): LocalAgentSelection | undefined {
  if (
    !enabled &&
    base?.id !== ACP_HOST_PERMISSION_MODE_ID &&
    base?.options.some(({ permissionMode }) => permissionMode === 'bypassPermissions')
  )
    return
  const options = base?.options.filter(({ permissionMode }) => permissionMode !== 'bypassPermissions') ?? [
    acpHostPermissionChoices[0]
  ]
  return {
    id: ACP_LAUNCH_PERMISSION_ID,
    currentValue: enabled
      ? ACP_LAUNCH_BYPASS_VALUE
      : base?.currentValue === 'bypassPermissions'
        ? 'default'
        : (base?.currentValue ?? 'default'),
    nativePermissionNames: base?.nativePermissionNames,
    options: [...options, { ...acpHostPermissionChoices[2], value: ACP_LAUNCH_BYPASS_VALUE }]
  }
}

export function isAcpHostPermissionMode(value: string): value is AcpHostPermissionMode {
  return acpHostPermissionChoices.some((choice) => choice.value === value)
}

export function getLocalAgentLaunchMode(
  config: Pick<LocalAgentConfiguration, 'presetId' | 'env'>
): LocalAgentSelection | undefined {
  const preset = getLocalAgentPreset(config.presetId)
  const catalog = preset?.modeForLaunch?.(config.env) ?? preset?.defaultMode
  return catalog && { ...catalog, options: [...catalog.options] }
}

export function getLocalPermissionChoice(mode: LocalAgentSelection | undefined, permission: AgentPermissionMode) {
  return mode?.options.find(
    ({ permissionMode, requiresConfirmation }) => permissionMode === permission && !requiresConfirmation
  )
}

export function getLocalSessionPermission(info?: LocalAgentSessionInfo) {
  return info?.launchPermission ?? info?.hostPermission ?? info?.mode
}

export interface LocalAgentSessionOverrides {
  thoughtLevel?: { configId: string; value: string; modelId?: string }
  configOptions?: Record<string, string | boolean>
  updatedAt: number
}

export interface LocalAgentNotice {
  severity: 'info' | 'warning' | 'error'
  title: string
  description?: string
}

export type LocalAgentConfigChoice = PermissionModeChoice & { description?: string | null }

export type LocalAgentConfigOption = {
  /** The option is valid only while its native session is connected. */
  liveOnly?: true
  id: string
  name: string
  description?: string | null
  category?: string | null
  role?: 'mode' | 'reasoning' | 'security'
  application?: PermissionModeApplication
} & (
  | { type: 'boolean'; currentValue: boolean; confirmationValue?: boolean }
  | {
      type: 'select'
      currentValue: string
      options: Array<LocalAgentConfigChoice | { group: string; name: string; options: LocalAgentConfigChoice[] }>
    }
)

export interface LocalAgentSessionInfo extends LocalAgentModelCatalog {
  modelSelection?: 'selectable' | 'current-only' | 'empty' | 'unsupported' | 'sign-in-required'
  configOptions?: LocalAgentConfigOption[]
  mode?: LocalAgentSelection
  hostPermission?: LocalAgentSelection
  launchPermission?: LocalAgentSelection
  thoughtLevel?: RuntimeEffortControl
  protocolInfo?: LocalAgentProtocolInfo
  images: boolean
  audio?: boolean
  resume: boolean
}

export type LocalAgentSessionView = {
  providerId?: string
  presetId?: LocalAgentConfiguration['presetId']
  subscriptionUsage?: true
} & (
  | {
      info: LocalAgentSessionInfo
      connecting?: never
      permissionUnavailable?: never
      idleMode?: never
      idleHostPermission?: never
      idleLaunchPermission?: never
    }
  | {
      info: null
      connecting?: true
      permissionUnavailable?: true
      idleMode?: LocalAgentSelection
      idleHostPermission?: LocalAgentSelection
      idleLaunchPermission?: LocalAgentSelection
    }
)

export const LocalApprovalDecisionSchema = z.enum(['accept', 'acceptForSession', 'acceptAlways', 'decline', 'cancel'])
export type LocalApprovalDecision = z.infer<typeof LocalApprovalDecisionSchema>

export function isLocalAllowDecision(decision: LocalApprovalDecision): boolean {
  return decision === 'accept' || decision === 'acceptForSession' || decision === 'acceptAlways'
}

export const LocalPermissionOptionsSchema = z.object({
  localPermissionOptions: z.array(
    z.object({
      optionId: z.string(),
      decision: LocalApprovalDecisionSchema,
      label: z
        .enum([
          'allow',
          'allow_once',
          'allow_session',
          'allow_always',
          'allow_always_target',
          'allow_always_host',
          'deny',
          'deny_always',
          'deny_always_host',
          'cancel'
        ])
        .optional(),
      labelTarget: z.string().optional(),
      name: z.string(),
      persistent: z.literal(true).optional(),
      warning: z.string().optional()
    })
  )
})
export type LocalPermissionOption = z.infer<typeof LocalPermissionOptionsSchema>['localPermissionOptions'][number]

export const LocalAgentCheckResultSchema = z.object({
  ok: z.boolean(),
  status: z.enum(['ready', 'not-installed', 'authentication-required', 'incompatible', 'failed']),
  error: z.string().optional(),
  protocolInfo: LocalAgentProtocolInfoSchema.optional()
})
export type LocalAgentCheckResult = z.infer<typeof LocalAgentCheckResultSchema>

export const LocalAgentInstallResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), reused: z.boolean(), path: z.string() }),
  z.object({
    ok: z.literal(false),
    reason: z.enum([
      'registry',
      'unsupported',
      'missing_runtime',
      'managed_runtime',
      'failed',
      'not_detected',
      'stopping'
    ]),
    manager: z.enum(['npm', 'uv', 'bun']).optional(),
    detail: z.string().optional()
  })
])
export type LocalAgentInstallResult = z.infer<typeof LocalAgentInstallResultSchema>

export const LocalAgentUninstallComponentSchema = z.object({ executable: z.string().min(1), path: z.string().min(1) })
export type LocalAgentUninstallComponent = z.infer<typeof LocalAgentUninstallComponentSchema>

export const LocalAgentUninstallResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(['busy', 'unsupported', 'changed', 'failed', 'partial']),
    detail: z.string().optional(),
    removed: z.array(z.string()).optional(),
    remaining: z.array(z.string()).optional()
  })
])
export type LocalAgentUninstallResult = z.infer<typeof LocalAgentUninstallResultSchema>

export const LocalAgentPlanEntrySchema = z.object({
  content: z.string(),
  priority: z.enum(['high', 'medium', 'low']),
  status: z.enum(['pending', 'in_progress', 'completed'])
})

export const LocalAgentPlanSchema = z.object({
  entries: z.array(LocalAgentPlanEntrySchema).optional(),
  markdown: z
    .object({
      content: z.string(),
      path: z.string().optional()
    })
    .optional(),
  removed: z.literal(true).optional()
})
export type LocalAgentPlan = z.infer<typeof LocalAgentPlanSchema>

export const LocalAcpSessionMessageSchema = z.object({
  messageId: z.string(),
  senderSessionId: z.string().optional(),
  senderTitle: z.string().optional(),
  recipientSessionId: z.string().optional(),
  recipientTitle: z.string().optional(),
  content: z.array(z.unknown()),
  parentToolCallId: z.string().optional()
})
export type LocalAcpSessionMessage = z.infer<typeof LocalAcpSessionMessageSchema>

export const LocalAcpToolSchema = z.object({
  turnEnded: z.boolean().optional(),
  title: z.string(),
  name: z.string().optional(),
  kind: z.string().optional(),
  status: z.enum(['pending', 'in_progress', 'completed', 'failed']).optional(),
  locations: z.array(z.object({ path: z.string(), line: z.number().nullish() })).optional(),
  content: z.array(z.unknown()).optional(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
  resultField: z.enum(['content', 'rawOutput']).optional(),
  diffPaths: z.array(z.string()).optional(),
  terminals: z.record(z.string(), z.string()).optional(),
  terminalDetails: z
    .record(
      z.string(),
      z.object({ truncated: z.boolean(), exitCode: z.number().optional(), signal: z.string().optional() })
    )
    .optional()
})
export type LocalAcpTool = z.infer<typeof LocalAcpToolSchema>

const localAcpToolTitleInput = z.object({ localAcpTool: LocalAcpToolSchema.pick({ title: true }) })

export function getLocalAcpToolDisplayName(toolName: string, input: unknown): string {
  if (!toolName.startsWith('ACP: ')) return toolName
  const title = localAcpToolTitleInput.safeParse(input).data?.localAcpTool.title
  return title?.trim() ? `ACP: ${title}` : toolName
}

const LOCAL_ACP_RAW_INPUT_PATH_KEYS = ['path', 'Path', 'file_path', 'filePath', 'TargetFile', 'target_file'] as const
const LOCAL_ACP_RAW_INPUT_COMMAND_KEYS = ['CommandLine', 'command', 'cmd'] as const

export function extractLocalAcpRawInputCommand(rawInput: unknown): { key: string; command: string } | undefined {
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) return undefined
  const record = rawInput as Record<string, unknown>
  for (const key of LOCAL_ACP_RAW_INPUT_COMMAND_KEYS) {
    const command = record[key]
    if (typeof command === 'string' && command.trim()) return { key, command }
  }
  return undefined
}

export function extractLocalAcpRawInputPaths(rawInput: unknown): string[] {
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) return []
  const record = rawInput as Record<string, unknown>
  const seen = new Set<string>()
  const paths: string[] = []
  for (const key of LOCAL_ACP_RAW_INPUT_PATH_KEYS) {
    const value = record[key]
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    paths.push(trimmed)
  }
  return paths
}

export interface LocalAcpAskUserQuestionOption {
  id?: string
  label: string
  description?: string
  preview?: string
}

export interface LocalAcpAskUserQuestionItem {
  id?: string
  question: string
  header: string
  options: LocalAcpAskUserQuestionOption[]
  multiSelect: boolean
}

export interface LocalAcpAskUserQuestionInput {
  questions: LocalAcpAskUserQuestionItem[]
  answers?: Record<string, string>
}

const LOCAL_ACP_ASK_USER_NAMES = new Set(['askuserquestion', 'askuser', 'askquestion', 'question'])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

export function isLocalAcpAskUserQuestionToolName(name: string | undefined): boolean {
  if (!name) return false
  const stripped = name
    .trim()
    .replace(/^acp:\s*/i, '')
    .replace(/^builtin_/, '')
    .replace(/^mcp__[^_]+__/, '')
  const normalized = stripped.replace(/[\s_-]+/g, '').toLowerCase()
  return LOCAL_ACP_ASK_USER_NAMES.has(normalized)
}

function normalizeAskUserOption(raw: unknown): LocalAcpAskUserQuestionOption | undefined {
  if (typeof raw === 'string') {
    const label = raw.trim()
    return label ? { label } : undefined
  }
  if (!isPlainRecord(raw)) return undefined
  const label = nonEmptyString(raw.label) ?? nonEmptyString(raw.name) ?? nonEmptyString(raw.title)
  if (!label) return undefined
  const id = nonEmptyString(raw.id)
  const description = nonEmptyString(raw.description)
  const preview = nonEmptyString(raw.preview)
  return {
    ...(id ? { id } : {}),
    label,
    ...(description ? { description } : {}),
    ...(preview ? { preview } : {})
  }
}

function normalizeAskUserQuestion(
  raw: unknown
): { item: LocalAcpAskUserQuestionItem; hasOptionsArray: boolean } | undefined {
  if (!isPlainRecord(raw)) return undefined
  const question = nonEmptyString(raw.question)
  if (!question) return undefined
  const id = nonEmptyString(raw.id)
  const header = nonEmptyString(raw.header) ?? nonEmptyString(raw.title) ?? question
  const hasOptionsArray = Array.isArray(raw.options)
  const options = Array.isArray(raw.options)
    ? raw.options.flatMap((entry) => {
        const option = normalizeAskUserOption(entry)
        return option ? [option] : []
      })
    : []
  const multiSelect = raw.multiSelect === true || raw.multi_select === true || raw.multiple === true
  return {
    item: {
      ...(id ? { id } : {}),
      question,
      header,
      options,
      multiSelect
    },
    hasOptionsArray
  }
}

function answerKeyForQuestion(rawKey: string, questions: readonly LocalAcpAskUserQuestionItem[]): string {
  const trimmed = rawKey.trim()
  const matched = questions.find((q) => q.id === trimmed || q.question === trimmed || q.header === trimmed)
  return matched ? (matched.id ?? matched.question) : rawKey
}

function normalizeAnswerRecord(
  raw: Record<string, unknown>,
  questions: readonly LocalAcpAskUserQuestionItem[]
): Record<string, string> | undefined {
  const normalized: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    let text: string | undefined
    if (typeof value === 'string') {
      text = value.trim()
    } else if (Array.isArray(value)) {
      const items = value
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean)
      if (items.length > 0) text = items.join(', ')
    }
    if (!text) continue
    normalized[answerKeyForQuestion(key, questions)] = text
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined
}

function extractQuotedAnswerPairs(
  text: string,
  questions: readonly LocalAcpAskUserQuestionItem[]
): Record<string, string> | undefined {
  const answers: Record<string, string> = {}
  const pairRegex = /"((?:[^"\\]|\\.)+)"\s*=\s*"((?:[^"\\]|\\.)*)"/g
  for (const match of text.matchAll(pairRegex)) {
    const rawKey = match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    const rawValue = match[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim()
    if (!rawValue) continue
    const trimmedKey = rawKey.trim()
    const matched = questions.find((q) => q.question === trimmedKey || q.id === trimmedKey)
    if (matched) answers[matched.id ?? matched.question] = rawValue
  }
  return Object.keys(answers).length > 0 ? answers : undefined
}

function collectAnswersFromValue(
  value: unknown,
  questions: readonly LocalAcpAskUserQuestionItem[],
  allowPlainSingleText: boolean
): Record<string, string> | undefined {
  if (value == null) return undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (isPlainRecord(parsed)) {
          const fromJson = collectAnswersFromValue(parsed, questions, allowPlainSingleText)
          if (fromJson) return fromJson
        }
      } catch {
        // Not valid JSON; continue checking text formats below.
      }
    }
    const quoted = extractQuotedAnswerPairs(trimmed, questions)
    if (quoted) return quoted
    if (allowPlainSingleText && questions.length === 1 && !trimmed.startsWith('{')) {
      return { [questions[0].id ?? questions[0].question]: trimmed }
    }
    return undefined
  }
  if (Array.isArray(value)) {
    const merged: Record<string, string> = {}
    for (const item of value) {
      const found = collectAnswersFromValue(item, questions, allowPlainSingleText)
      if (found) Object.assign(merged, found)
    }
    return Object.keys(merged).length > 0 ? merged : undefined
  }
  if (!isPlainRecord(value)) return undefined
  if (isPlainRecord(value.answers)) {
    const fromMap = normalizeAnswerRecord(value.answers, questions)
    if (fromMap) return fromMap
  }
  if (questions.length === 1 && typeof value.answer === 'string' && value.answer.trim()) {
    return { [questions[0].id ?? questions[0].question]: value.answer.trim() }
  }
  if (value.type === 'content' && 'content' in value) {
    return collectAnswersFromValue(value.content, questions, allowPlainSingleText)
  }
  if (typeof value.text === 'string') {
    return collectAnswersFromValue(value.text, questions, allowPlainSingleText)
  }
  if (Array.isArray(value.content)) {
    return collectAnswersFromValue(value.content, questions, allowPlainSingleText)
  }
  return undefined
}

export function extractLocalAcpAskUserQuestion(
  tool: Pick<LocalAcpTool, 'name' | 'title' | 'rawInput' | 'rawOutput' | 'content' | 'status'>,
  output?: unknown
): { input: LocalAcpAskUserQuestionInput; output?: LocalAcpAskUserQuestionInput } | undefined {
  if (
    !isPlainRecord(tool.rawInput) ||
    !Array.isArray(tool.rawInput.questions) ||
    tool.rawInput.questions.length === 0
  ) {
    return undefined
  }
  const hasName = isLocalAcpAskUserQuestionToolName(tool.name) || isLocalAcpAskUserQuestionToolName(tool.title)
  const questions: LocalAcpAskUserQuestionItem[] = []
  let anyOptionsArray = false
  for (const rawItem of tool.rawInput.questions) {
    const normalized = normalizeAskUserQuestion(rawItem)
    if (!normalized) return undefined
    questions.push(normalized.item)
    if (normalized.hasOptionsArray) anyOptionsArray = true
  }
  if (!hasName && !anyOptionsArray) return undefined

  const inputAnswers = isPlainRecord(tool.rawInput.answers)
    ? normalizeAnswerRecord(tool.rawInput.answers, questions)
    : undefined
  const input: LocalAcpAskUserQuestionInput = {
    questions,
    ...(inputAnswers ? { answers: inputAnswers } : {})
  }

  if (tool.status === 'failed') {
    return { input }
  }

  const allowPlainSingleText = tool.status === 'completed'
  const mergedAnswers: Record<string, string> = { ...inputAnswers }
  for (const candidate of [tool.content, tool.rawOutput, output]) {
    const found = collectAnswersFromValue(candidate, questions, allowPlainSingleText)
    if (found) Object.assign(mergedAnswers, found)
  }

  return Object.keys(mergedAnswers).length > 0 ? { input, output: { ...input, answers: mergedAnswers } } : { input }
}
