import { ArrowRight, ArrowUpRight, Bot, Loader2, ShieldCheck, TriangleAlert } from 'lucide-react'
import { type ComponentType, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWRImmutable from 'swr/immutable'

import {
  formatShellCommandArgv,
  isAllowApprovalDecision,
  type ToolApprovalOption
} from '@cherrystudio/agent-runtime/tools'
import { ScrollArea } from '@cherrystudio/ui'
import { Button, Kbd } from '@cherrystudio/ui'
import { useQuery } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { MessageDisclosure } from '@renderer/components/chat/messages/blocks/MessageDisclosure'
import { TerminalOutput } from '@renderer/components/chat/messages/tools/agent/TerminalOutput'
import {
  isValidAgentToolsType,
  resolveAgentToolPresentation,
  resolveCanonicalToolPresentation
} from '@renderer/components/chat/messages/tools/agent/toolRendererRegistry'
import { UnknownToolRenderer } from '@renderer/components/chat/messages/tools/agent/UnknownToolRenderer'
import { getAgentConfigToolKind } from '@renderer/components/chat/messages/tools/model/agentConfigTool'
import { toolDisplayTitle } from '@renderer/components/chat/messages/tools/model/toolCallView'
import type { ToolCallView } from '@renderer/components/chat/messages/tools/model/toolCallView'
import { AgentToolsType } from '@renderer/components/chat/messages/tools/shared/agentToolTypes'
import { ToolArgsTable } from '@renderer/components/chat/messages/tools/shared/ArgsTable'
import type { MessageToolApprovalInput } from '@renderer/components/chat/messages/types'
import CopyButton from '@renderer/components/CopyButton'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { AgentConfigToolKind } from '@shared/ai/agentConfigToolKind'
import type { AgentConfigChangePreview as ConfigPreview } from '@shared/ai/agentConfigToolOutput'
import { KB_MANAGE_TOOL_NAME, kbManageInputSchema } from '@shared/ai/builtinTools'
import { joinCommandRuleLabels } from '@shared/ai/commandApproval'
import { getPermissionRiskEffects, type PermissionRiskEffect } from '@shared/ai/permissionRisk'
import { CHERRY_MCP_SERVER, LEGACY_CHERRY_MCP_SERVER, matchesCherryServer } from '@shared/ai/tools/cherryToolIdentity'
import { isDataApiResourceNotFoundError } from '@shared/data/api/errors'
import { getKnowledgeItemDisplayTitle } from '@shared/data/types/knowledge'
import type { CommandApprovalDetails, CommandApprovalSummary } from '@shared/data/types/uiParts'
import { isPlainRecord, nonEmptyString } from '@shared/utils/type'

import type { ComposerOverride } from '../ComposerContext'
import { AgentConfigChangePreview } from './AgentConfigChangePreview'
import type { PermissionRequestComposerRequest } from './permissionRequestComposerRequest'
import { DecisionDock } from './shared/DecisionDock'

export type { PermissionRequestComposerRequest } from './permissionRequestComposerRequest'
export { findNextPendingPermissionRequest } from './permissionRequestComposerRequest'

const logger = loggerService.withContext('PermissionRequestComposer')

const AGENT_CONFIG_TITLE_KEYS: Record<AgentConfigToolKind, string> = {
  create_agent: 'agent.toolPermission.agent_config.title.create_agent',
  create_assistant: 'agent.toolPermission.agent_config.title.create_assistant',
  update: 'agent.toolPermission.agent_config.title.update',
  self_update: 'agent.toolPermission.agent_config.title.self_update'
}

const LOCAL_PERMISSION_LABEL_KEYS = {
  allow: 'agent.toolPermission.button.allow',
  allow_once: 'local_agents.allow_once',
  allow_session: 'local_agents.allow_session',
  allow_always: 'local_agents.allow_always',
  deny: 'agent.toolPermission.button.deny',
  cancel: 'common.cancel'
} as const

type TranslateFn = ReturnType<typeof useTranslation>['t']

function resolveLocalPermissionLabel(option: ToolApprovalOption, t: TranslateFn): string {
  if (!option.label) return option.name
  switch (option.label) {
    case 'allow_always_target':
      return option.labelTarget ? t('local_agents.allow_always_target', { target: option.labelTarget }) : option.name
    case 'allow_always_host':
      return option.labelTarget ? t('local_agents.allow_always_host', { host: option.labelTarget }) : option.name
    case 'deny_always':
      return t('local_agents.deny_always')
    case 'deny_always_host':
      return option.labelTarget ? t('local_agents.deny_always_host', { host: option.labelTarget }) : option.name
    default:
      return t(LOCAL_PERMISSION_LABEL_KEYS[option.label])
  }
}

const COMPACT_PERMISSION_LABEL_MAX_COLUMNS = 20
const COMPACT_PERMISSION_ROW_MAX_COLUMNS = 60

// Wide CJK/full-width glyphs occupy ~2 Latin columns; measure visual columns instead of UTF-16 length.
function measureLabelColumns(text: string): number {
  let columns = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    columns += code >= 0x1100 ? 2 : 1
  }
  return columns
}

function shouldStackLocalPermissionOptions(
  entries: readonly { option: ToolApprovalOption; buttonLabel: string }[],
  {
    keyboardShortcuts,
    primaryAllowOption,
    primaryRejectOption,
    containerWidth
  }: {
    keyboardShortcuts: boolean
    primaryAllowOption: ToolApprovalOption | undefined
    primaryRejectOption: ToolApprovalOption | undefined
    containerWidth: number
  }
): boolean {
  // Unmapped prose choices belong in a vertical option list rather than an inline verb bar.
  if (entries.length > 4 || entries.some((entry) => !entry.option.label)) {
    return true
  }
  const hasShortcutBadge = (option: ToolApprovalOption) =>
    keyboardShortcuts && (option === primaryAllowOption || option === primaryRejectOption)
  if (containerWidth > 0) {
    const estimatedRowPx =
      entries.reduce(
        (sum, entry) =>
          sum + measureLabelColumns(entry.buttonLabel) * 8 + 28 + (hasShortcutBadge(entry.option) ? 44 : 0),
        0
      ) +
      Math.max(0, entries.length - 1) * 8
    return estimatedRowPx > containerWidth
  }
  // Use conservative limits until the dock has a measurable width.
  if (entries.some((entry) => measureLabelColumns(entry.buttonLabel) > COMPACT_PERMISSION_LABEL_MAX_COLUMNS)) {
    return true
  }
  const totalColumns = entries.reduce(
    (sum, entry) => sum + measureLabelColumns(entry.buttonLabel) + 4 + (hasShortcutBadge(entry.option) ? 4 : 0),
    0
  )
  return totalColumns > COMPACT_PERMISSION_ROW_MAX_COLUMNS
}

function orderLocalPermissionOptions(
  options: readonly ToolApprovalOption[],
  primaryAllowOption: ToolApprovalOption | undefined,
  primaryRejectOption: ToolApprovalOption | undefined,
  stacked: boolean
): ToolApprovalOption[] {
  const isAllow = (option: ToolApprovalOption) => isAllowApprovalDecision(option.decision)
  const secondaryAllows = options.filter((option) => isAllow(option) && option !== primaryAllowOption)
  const otherRejects = options.filter((option) => !isAllow(option) && option !== primaryRejectOption)

  if (stacked) {
    // Place the highest-priority allow/reject actions first in vertical stacks.
    secondaryAllows.sort((a, b) => Number(a.decision === 'acceptAlways') - Number(b.decision === 'acceptAlways'))
    return [
      ...(primaryAllowOption ? [primaryAllowOption] : []),
      ...secondaryAllows,
      ...(primaryRejectOption ? [primaryRejectOption] : []),
      ...otherRejects
    ]
  }

  // Inline rows mirror Cherry Studio's built-in order: negative actions left, primary allow far right.
  return [
    ...otherRejects,
    ...(primaryRejectOption ? [primaryRejectOption] : []),
    ...secondaryAllows,
    ...(primaryAllowOption ? [primaryAllowOption] : [])
  ]
}

export type PermissionRequestComposerProps = {
  keyboardShortcuts?: boolean
  request: PermissionRequestComposerRequest
  onRespond: (input: MessageToolApprovalInput) => void | Promise<void>
  className?: string
  agentName?: string
  localPresetId?: string
  requiresAgentConfigPreview?: boolean
  onOpenSource?: (source: NonNullable<PermissionRequestComposerRequest['source']>) => void
}

type PermissionRequestComposerOverrideOptions = {
  request: PermissionRequestComposerRequest
  onRespond: (input: MessageToolApprovalInput) => void | Promise<void>
  component?: ComponentType<PermissionRequestComposerProps>
  agentName?: string
  localPresetId?: string
}

function isMcpToolCall(toolCall: ToolCallView): boolean {
  return toolCall.identity.toolType === 'mcp' && toolCall.identity.mcp !== undefined
}

function normalizeArgs(args: unknown): Record<string, unknown> | unknown[] | null {
  if (args === undefined || args === null) return null
  if (Array.isArray(args)) return args
  if (isPlainRecord(args)) return args
  return { value: args }
}

const BUILTIN_TOOLS_WITH_OWN_PREVIEW_SCROLL = new Set<string>([
  AgentToolsType.Bash,
  AgentToolsType.BashOutput,
  AgentToolsType.Glob,
  AgentToolsType.Grep,
  AgentToolsType.Read,
  AgentToolsType.Skill,
  AgentToolsType.Write
])

function BuiltinPreviewContent({ toolName, renderBody }: { toolName: string; renderBody: () => React.ReactNode }) {
  const children = renderBody()
  if (children === undefined || children === null || BUILTIN_TOOLS_WITH_OWN_PREVIEW_SCROLL.has(toolName)) {
    return <>{children}</>
  }

  return (
    <ScrollArea
      viewportProps={{ className: 'overflow-x-hidden', 'data-testid': 'permission-builtin-body-scroll' }}
      className="max-h-60">
      {children}
    </ScrollArea>
  )
}

export function createPermissionRequestComposerOverride({
  request,
  onRespond,
  component: Component = PermissionRequestComposer,
  agentName,
  localPresetId
}: PermissionRequestComposerOverrideOptions): ComposerOverride {
  return {
    id: `tool-permission:${request.approvalId}`,
    priority: 90,
    composerWidth: true,
    render: ({ className }) => (
      <Component
        request={request}
        onRespond={onRespond}
        className={className}
        agentName={agentName}
        localPresetId={localPresetId}
      />
    )
  }
}

function BuiltinPermissionPreview({ toolCall }: { toolCall: ToolCallView }) {
  const { t } = useTranslation()
  const toolName = toolCall.identity.displayName
  const input = toolCall.input as Record<string, unknown> | string | undefined
  const canonicalTool = toolCall.canonical
  const presentation = canonicalTool
    ? resolveCanonicalToolPresentation(canonicalTool, { toolCallId: undefined })
    : isValidAgentToolsType(toolName)
      ? resolveAgentToolPresentation(toolName, input)
      : UnknownToolRenderer({ toolName, input })

  // Approval must expose the proposed contents even when a completed Write has no verified diff.
  const write =
    canonicalTool?.kind === 'write' ? canonicalTool : toolName === 'Write' && isPlainRecord(input) ? input : undefined
  if (write && typeof write.content === 'string') {
    const path = 'file_path' in write ? write.file_path : write.filePath
    return (
      <div className="space-y-2 px-3 py-2">
        {typeof path === 'string' && <div className="break-all font-mono text-xs">{path}</div>}
        <ScrollArea className="max-h-60">
          <pre className="m-0 whitespace-pre-wrap break-all font-mono text-xs">{write.content}</pre>
        </ScrollArea>
      </div>
    )
  }
  const hasCustomLabel = canonicalTool?.kind === 'generic' || canonicalTool?.kind === 'custom'
  const canonicalDescription =
    canonicalTool && 'filePath' in canonicalTool
      ? canonicalTool.filePath
      : canonicalTool && 'title' in canonicalTool
        ? canonicalTool.title
        : canonicalTool?.kind === 'custom'
          ? canonicalTool.fallback.title
          : undefined
  const canExpand = Boolean(presentation.renderBody)

  return (
    <div className="w-full overflow-clip bg-transparent [overflow-clip-margin:3px]">
      <MessageDisclosure.Root defaultExpanded className="border-none">
        <MessageDisclosure.Header className="w-fit gap-0">
          <MessageDisclosure.Trigger
            chevron="none"
            expandable={canExpand}
            className={cn(
              'min-h-7 w-fit justify-start gap-2 rounded-md border-0 bg-transparent px-3 py-2 text-left text-[13px] leading-5 font-normal text-muted-foreground hover:no-underline focus-visible:bg-accent/50 disabled:pointer-events-none disabled:opacity-50',
              presentation.headerClassName
            )}>
            {hasCustomLabel ? (
              presentation.header
            ) : (
              <PermissionPreviewHeader
                toolName={toolDisplayTitle(toolCall.identity, t)}
                description={canonicalDescription}
              />
            )}
          </MessageDisclosure.Trigger>
          {presentation.actions ? <div className="shrink-0 empty:hidden">{presentation.actions}</div> : null}
        </MessageDisclosure.Header>
        {canExpand && presentation.renderBody && (
          <MessageDisclosure.Content
            lazy
            deferMount
            data-testid={`collapse-content-${presentation.key}`}
            className={cn(
              'mt-1.5 max-h-none overflow-visible rounded-xl bg-transparent p-2 text-[13px] leading-5 text-foreground',
              presentation.bodyClassName
            )}>
            <BuiltinPreviewContent toolName={toolName} renderBody={presentation.renderBody} />
          </MessageDisclosure.Content>
        )}
      </MessageDisclosure.Root>
    </div>
  )
}

type ConfigPreviewProps = { data?: ConfigPreview; failed: boolean }

function KnowledgeWriteDestination({ baseId, groupId }: { baseId: string; groupId?: string }) {
  const { t } = useTranslation()
  const {
    data: base,
    isLoading: isBaseLoading,
    error: baseError
  } = useQuery('/knowledge-bases/:id', {
    params: { id: baseId },
    enabled: groupId === undefined
  })
  const {
    data: item,
    isLoading,
    error
  } = useQuery('/knowledge-items/:id', {
    params: { id: groupId ?? '' },
    enabled: groupId !== undefined
  })

  if (groupId === undefined) {
    const baseName = !baseError && base?.id === baseId ? base.name.trim() : undefined
    return (
      <li className="break-all">
        {isBaseLoading
          ? t('common.loading')
          : baseName
            ? t('agent.toolPermission.knowledge.baseRoot', { name: baseName })
            : t('agent.toolPermission.knowledge.root')}
      </li>
    )
  }

  if (isLoading) {
    return <li className="break-all">{t('common.loading')}</li>
  }

  const folder =
    !error && item?.baseId === baseId && item.type === 'directory'
      ? item.data.relativePath || getKnowledgeItemDisplayTitle(item)
      : undefined

  if (folder) {
    return <li className="break-all">{folder}</li>
  }

  const unresolvedText = error
    ? isDataApiResourceNotFoundError(error, 'KnowledgeItem')
      ? t('agent.toolPermission.knowledge.unresolvedNotFound')
      : t('agent.toolPermission.knowledge.unresolved')
    : item && item.baseId !== baseId
      ? t('agent.toolPermission.knowledge.unresolvedWrongBase')
      : t('agent.toolPermission.knowledge.unresolved')

  return (
    <li className="break-words text-warning-subtle-foreground">
      <span className="inline-flex items-start gap-1 align-top">
        <TriangleAlert aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
        <span>{unresolvedText}</span>
      </span>
    </li>
  )
}

function McpPermissionPreview({
  toolCall,
  configPreview
}: {
  toolCall: ToolCallView
  configPreview: ConfigPreviewProps | null
}) {
  const { t } = useTranslation()
  const args = normalizeArgs(toolCall.input)
  const argsPreview = args ? (
    <ScrollArea
      viewportProps={{ className: 'overflow-x-hidden', 'data-testid': 'permission-mcp-args-scroll' }}
      className="max-h-60">
      <ToolArgsTable args={args} title={t('message.tools.sections.input')} />
    </ScrollArea>
  ) : (
    <div className="py-2 text-muted-foreground text-xs">{t('message.tools.noData')}</div>
  )

  return (
    <div className="px-3 py-2">
      {/* The card title already names an Agent config call, so its preview skips the raw tool name. */}
      {configPreview ? (
        <AgentConfigChangePreview {...configPreview} args={argsPreview} />
      ) : (
        <>
          <PermissionPreviewHeader
            toolName={toolDisplayTitle(toolCall.identity, t)}
            description={toolCall.identity.mcp?.description}
          />
          {argsPreview}
        </>
      )}
    </div>
  )
}

function getShellPreview(
  toolCall: ToolCallView,
  commandPolicy?: CommandApprovalDetails
): { command: string; cwd?: string } | undefined {
  const canonicalTool = toolCall.canonical
  const isShellName = ['Bash', 'bash', 'pwsh', 'powershell'].includes(toolCall.identity.displayName)
  if (isMcpToolCall(toolCall) || (!isShellName && canonicalTool?.kind !== 'shell')) {
    return undefined
  }
  const args = isPlainRecord(toolCall.input) ? toolCall.input : undefined
  const rawCommand = nonEmptyString(args?.command)
  let command: string | undefined
  if (rawCommand) {
    const argv =
      Array.isArray(args?.args) && args.args.every((item): item is string => typeof item === 'string')
        ? args.args
        : undefined
    command = argv?.length ? formatShellCommandArgv(rawCommand, argv) : rawCommand
  } else if (canonicalTool?.kind === 'shell') {
    command = nonEmptyString(canonicalTool.command)
  }
  if (!command) return undefined

  const cwd =
    nonEmptyString(commandPolicy?.cwd) ??
    (canonicalTool?.kind === 'shell' ? nonEmptyString(canonicalTool.cwd) : undefined) ??
    nonEmptyString(args?.cwd)

  return { command, ...(cwd && { cwd }) }
}

function ShellCommandPreview({ command, cwd }: { command: string; cwd?: string }) {
  const { t } = useTranslation()
  const tailStart = cwd ? Math.max(cwd.lastIndexOf('/'), cwd.lastIndexOf('\\')) + 1 : 0
  return (
    <div className="relative mt-2 overflow-hidden rounded-lg bg-muted/40" data-testid="permission-preview">
      {cwd ? (
        <div className="flex min-w-0 px-2.5 pt-2 pr-9 font-mono text-[11px] text-muted-foreground" title={cwd}>
          <span className="sr-only">{t('agent.toolPermission.workingDirectory')}: </span>
          <span className="min-w-[2.5em] truncate">{cwd.slice(0, tailStart)}</span>
          <span className="shrink-0 whitespace-nowrap">{cwd.slice(tailStart)}</span>
        </div>
      ) : null}
      <TerminalOutput
        content={command}
        commandMode
        maxHeight="10rem"
        className={cn('rounded-none bg-transparent pr-9 dark:bg-transparent', cwd && 'pt-0.5')}
      />
      <div className="absolute top-2 right-2.5 flex">
        <CopyButton
          className="text-muted-foreground hover:text-foreground"
          textToCopy={command}
          tooltip={t('common.copy')}
          successFeedback="icon"
        />
      </div>
    </div>
  )
}

/** Says what the command does first; the files and the command itself stay one click away. */
function SummarizedCommand({
  summary,
  command,
  cwd
}: {
  summary: CommandApprovalSummary
  command: string
  cwd?: string
}) {
  const { t } = useTranslation()
  return (
    <div className="mt-2 px-1" data-testid="command-approval-summary">
      <p className="break-words text-foreground text-sm">{summary.text}</p>
      {summary.files?.length ? (
        <MessageDisclosure.Root className="mt-1">
          <MessageDisclosure.Trigger className="text-xs">
            {t('agent.toolPermission.viewFiles', { count: summary.files.length })}
          </MessageDisclosure.Trigger>
          <MessageDisclosure.Content>
            <ScrollArea viewportProps={{ className: 'overflow-x-hidden' }} className="max-h-48 rounded-lg bg-muted/40">
              <ul className="space-y-1.5 px-3 py-2 text-xs" data-testid="command-approval-files">
                {summary.files.map(({ from, to }) => (
                  <li key={from}>
                    <div className="break-all text-muted-foreground">{from}</div>
                    <div className="flex items-start gap-1 text-foreground">
                      <ArrowRight aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 break-all">{to}</span>
                    </div>
                  </li>
                ))}
              </ul>
            </ScrollArea>
          </MessageDisclosure.Content>
        </MessageDisclosure.Root>
      ) : null}
      <MessageDisclosure.Root className="mt-1">
        <MessageDisclosure.Trigger className="text-xs">
          {t('agent.toolPermission.viewCommand')}
        </MessageDisclosure.Trigger>
        <MessageDisclosure.Content>
          {summary.path ? (
            <p className="break-all font-mono text-[11px] text-muted-foreground">{summary.path}</p>
          ) : null}
          <ShellCommandPreview command={command} cwd={cwd} />
        </MessageDisclosure.Content>
      </MessageDisclosure.Root>
    </div>
  )
}

// Older approvals can carry this warning as plain English without a reason code.
function localizeApprovalWarning(text: string, t: TranslateFn): string {
  return /^A variable in this command can['’]t be checked before it runs\.?$/.test(text)
    ? t('agent.toolPermission.variableWarning')
    : text
}

function CommandPolicySummary({
  policy,
  command,
  showCwd
}: {
  policy: CommandApprovalDetails
  command?: string
  showCwd: boolean
}) {
  const { t } = useTranslation()
  const labels = policy.rules.flatMap((rule) => (rule.label ? [rule.label] : []))
  const reasonIsRuleSummary =
    labels.length > 0 && labels.length === policy.rules.length && policy.reason === joinCommandRuleLabels(labels)
  const icon = <TriangleAlert aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-warning-subtle-foreground" />

  return (
    <div className="mt-2.5 space-y-1.5 px-1 text-xs" data-testid="command-policy-summary">
      {reasonIsRuleSummary ? null : (
        <p className="flex items-start gap-1.5 text-warning-subtle-foreground">
          {icon}
          <span>{localizeApprovalWarning(policy.reason, t)}</span>
        </p>
      )}
      {policy.rules.length > 0 ? (
        <div className={cn('flex min-w-0 items-start gap-1.5', !reasonIsRuleSummary && 'pl-4.5')}>
          {reasonIsRuleSummary ? icon : null}
          <ul className="flex min-w-0 flex-wrap gap-1.5">
            {policy.rules.map((rule, index) => {
              // A single-command invocation matches as a whole; repeating it next to the preview adds nothing.
              const showEvidence = !rule.label || rule.evidence.trim() !== command?.trim()
              return (
                <li
                  key={`${rule.ruleId}:${index}`}
                  title={showEvidence ? rule.evidence : undefined}
                  className="inline-flex min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap rounded-md bg-muted px-2 py-px text-foreground leading-[18px] dark:bg-muted/60">
                  {rule.label ? <span>{rule.label}</span> : null}
                  {showEvidence ? (
                    <code className="min-w-0 max-w-[28ch] truncate font-mono text-[11px] text-muted-foreground">
                      {rule.evidence}
                    </code>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
      {showCwd && policy.cwd ? (
        <p className="break-all text-muted-foreground">
          {t('agent.toolPermission.workingDirectory')}: <span className="font-mono">{policy.cwd}</span>
        </p>
      ) : null}
    </div>
  )
}

function PermissionPreview({
  toolCall,
  configPreview
}: {
  toolCall: ToolCallView
  configPreview: ConfigPreviewProps | null
}) {
  const { t } = useTranslation()
  const { identity, canonical, input } = toolCall
  const isKnowledgeTool =
    identity.displayName === KB_MANAGE_TOOL_NAME &&
    (identity.toolType === 'builtin' ||
      matchesCherryServer(identity.mcp?.serverId, CHERRY_MCP_SERVER.KNOWLEDGE, [LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS]))
  const knowledgeInput = isKnowledgeTool ? kbManageInputSchema.safeParse(input).data : undefined
  const baseId = knowledgeInput?.action === 'add' ? knowledgeInput.baseId : undefined
  const groupIds = knowledgeInput?.items?.map((item) => item.groupId ?? knowledgeInput.groupId) ?? [
    knowledgeInput?.groupId
  ]
  const destinationsLabel = t('agent.toolPermission.knowledge.destinations')
  const showMcpPreview =
    isMcpToolCall(toolCall) &&
    (!canonical || canonical.kind === 'generic' || canonical.kind === 'custom' || configPreview !== null)

  return (
    <>
      {baseId ? (
        <ScrollArea className="max-h-28 border-b border-border text-xs" contentProps={{ className: 'px-3 py-2' }}>
          <div className="mb-1 font-medium">{destinationsLabel}</div>
          <ol aria-label={destinationsLabel} className={cn(groupIds.length > 1 && 'list-decimal ps-5')}>
            {groupIds.map((groupId, index) => (
              <KnowledgeWriteDestination key={index} baseId={baseId} groupId={groupId} />
            ))}
          </ol>
        </ScrollArea>
      ) : null}
      {showMcpPreview ? (
        <McpPermissionPreview toolCall={toolCall} configPreview={configPreview} />
      ) : (
        <BuiltinPermissionPreview toolCall={toolCall} />
      )}
    </>
  )
}

function getPermissionRequestSubtitle(request: PermissionRequestComposerRequest): string | null {
  const title = request.title.trim()
  const toolName = request.toolCall.identity.displayName.trim()

  if (!title || title === toolName) return null
  return title
}

function PermissionPreviewHeader({ toolName, description }: { toolName: string; description?: string }) {
  return (
    <div className="min-w-0 text-foreground text-sm">
      <div className="truncate font-medium">{toolName}</div>
      {description ? (
        <div className="mt-0.5 line-clamp-2 text-muted-foreground text-xs leading-4">{description}</div>
      ) : null}
    </div>
  )
}

const RISK_EFFECT_TONE: Record<PermissionRiskEffect, string> = {
  destructive: 'text-destructive',
  irreversible: 'text-destructive',
  network: 'text-warning'
}

function PermissionRiskSummary({ toolName, args }: { toolName: string; args: unknown }) {
  const { t } = useTranslation()
  const effects = getPermissionRiskEffects(toolName, args)
  if (effects.length === 0) return null
  const effectLabels: Record<PermissionRiskEffect, string> = {
    destructive: t('agent.toolPermission.risk.destructive'),
    irreversible: t('agent.toolPermission.risk.irreversible'),
    network: t('agent.toolPermission.risk.network')
  }

  return (
    <div
      data-testid="permission-risk-summary"
      className="mt-2 rounded-[12px] border border-border bg-background px-3 py-2">
      <div className="font-medium text-muted-foreground text-xs">{t('agent.toolPermission.risk.title')}</div>
      <ul className="mt-1 space-y-0.5">
        {effects.map((effect) => (
          <li key={effect} className={`flex items-start gap-1.5 text-xs leading-4 ${RISK_EFFECT_TONE[effect]}`}>
            <TriangleAlert aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
            {effectLabels[effect]}
          </li>
        ))}
      </ul>
    </div>
  )
}

export default function PermissionRequestComposer({
  request,
  onRespond,
  className,
  keyboardShortcuts = true,
  agentName,
  localPresetId,
  requiresAgentConfigPreview = false,
  onOpenSource
}: PermissionRequestComposerProps) {
  const { t } = useTranslation()
  const [submittingApprovalId, setSubmittingApprovalId] = useState<string | null>(null)
  const [rejectionDraft, setRejectionDraft] = useState({ approvalId: request.approvalId, value: '' })
  const actionsRef = useRef<HTMLDivElement>(null)
  const [actionsWidth, setActionsWidth] = useState(0)

  useEffect(() => {
    // Measure the available row, since the buttons change width when a denial is typed.
    const el = actionsRef.current?.parentElement
    if (!el) return
    const updateWidth = () => {
      const next = el.clientWidth
      setActionsWidth((prev) => (prev === next ? prev : next))
    }
    updateWidth()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateWidth)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const isSubmitting = submittingApprovalId === request.approvalId
  const rejectionReason = rejectionDraft.approvalId === request.approvalId ? rejectionDraft.value : ''
  // A typed reason means the user is denying — Enter must not approve behind their back.
  const hasRejectionReason = rejectionReason.trim().length > 0
  const localOptions = request.approvalOptions ?? request.toolCall.approvalPrompt?.options
  const optionWarnings = localOptions
    ? [...new Set(localOptions.flatMap((option) => (option.warning?.trim() ? [option.warning.trim()] : [])))]
    : []
  const primaryAllowOption = localOptions
    ? (localOptions.find((option) => option.decision === 'accept') ??
      localOptions.find((option) => option.decision === 'acceptForSession'))
    : undefined
  const temporaryRejects = localOptions?.filter(
    (option) =>
      !isAllowApprovalDecision(option.decision) &&
      !option.persistent &&
      option.label !== 'deny_always' &&
      option.label !== 'deny_always_host'
  )
  const primaryRejectOption =
    temporaryRejects?.find((option) => option.label === 'deny') ??
    temporaryRejects?.find((option) => option.decision === 'decline') ??
    temporaryRejects?.find((option) => option.decision === 'cancel' || option.label === 'cancel')
  const prompt = request.toolCall.approvalPrompt
  const denialDelivery =
    prompt?.denialDelivery && primaryRejectOption
      ? primaryRejectOption.decision === 'cancel'
        ? 'followUp'
        : prompt.denialDelivery
      : undefined
  const acceptsReason = !localOptions || denialDelivery || (prompt?.acceptsDenialReason && !!primaryRejectOption)
  const resolvedLocalOptions = localOptions?.map((option) => ({
    option,
    buttonLabel:
      option.label === 'cancel' && temporaryRejects?.length === 1 && option === primaryRejectOption
        ? t('agent.toolPermission.button.deny')
        : resolveLocalPermissionLabel(option, t)
  }))
  const isStackedLocalLayout = Boolean(
    resolvedLocalOptions &&
    shouldStackLocalPermissionOptions(resolvedLocalOptions, {
      keyboardShortcuts,
      primaryAllowOption,
      primaryRejectOption,
      containerWidth: actionsWidth
    })
  )
  const orderedLocalOptions = localOptions
    ? orderLocalPermissionOptions(localOptions, primaryAllowOption, primaryRejectOption, isStackedLocalLayout).map(
        (option) => resolvedLocalOptions!.find((entry) => entry.option === option)!
      )
    : undefined
  const configKind = getAgentConfigToolKind(request.toolCall)
  const { data: configPreview, error: configPreviewError } = useSWRImmutable(
    configKind ? ['ai.agent.preview_config_change', request.approvalId] : null,
    ([, approvalId]) => ipcApi.request('ai.agent.preview_config_change', { approvalId })
  )
  const cannotApprove = isSubmitting || (requiresAgentConfigPreview && !!configKind && !configPreview?.ok)
  // The preview already shows the description, so an Agent config call needs no subtitle.
  const subtitle = configKind ? null : getPermissionRequestSubtitle(request)
  const shellPreview = getShellPreview(request.toolCall, request.commandPolicy)

  const respond = useCallback(
    async (input: MessageToolApprovalInput, action: 'approve' | 'deny') => {
      const approvalId = request.approvalId
      setSubmittingApprovalId(approvalId)
      try {
        await onRespond(input)
      } catch (error) {
        logger.error('Failed to send permission response', error as Error, {
          action,
          approvalId
        })
        toast.error(t('agent.toolPermission.error.sendFailed'))
        setSubmittingApprovalId((current) => (current === approvalId ? null : current))
      }
    },
    [onRespond, request.approvalId, t]
  )

  const approve = useCallback(async () => {
    if (cannotApprove) return
    await respond(
      {
        match: request.match,
        approved: true
      },
      'approve'
    )
  }, [cannotApprove, request.match, respond])

  const deny = useCallback(async () => {
    if (isSubmitting) return
    const reason = rejectionReason.trim() || undefined
    await respond(
      {
        match: request.match,
        approved: false,
        ...(primaryRejectOption && { updatedInput: { localPermissionOption: primaryRejectOption.optionId } }),
        ...(reason && denialDelivery && { denialDelivery }),
        reason
      },
      'deny'
    )
  }, [denialDelivery, isSubmitting, primaryRejectOption, rejectionReason, request.match, respond])

  function handlePermissionShortcut(key: 'Enter' | 'Escape') {
    if (isSubmitting) return false
    if (key === 'Escape' || hasRejectionReason) {
      if (localOptions && !primaryRejectOption) return false
      void deny()
    } else if (cannotApprove) {
      return false
    } else if (localOptions) {
      if (!primaryAllowOption) return false
      void respond(
        {
          match: request.match,
          approved: true,
          updatedInput: { localPermissionOption: primaryAllowOption.optionId }
        },
        'approve'
      )
    } else {
      void approve()
    }
    return true
  }

  return (
    <div
      data-composer-viewport-inset-target=""
      // pointer-events-auto: the composer dock stack is click-through; override
      // composers re-enable interaction on their own root.
      className={cn('pointer-events-auto relative z-2 flex min-w-0 flex-col px-4.5 pt-0 pb-4.5', className)}>
      <DecisionDock
        onPermissionShortcut={keyboardShortcuts ? handlePermissionShortcut : undefined}
        title={
          <>
            <h2 className="flex shrink-0 items-center gap-2 font-semibold text-foreground text-sm leading-5">
              <span className="inline-flex shrink-0 text-muted-foreground">
                <ShieldCheck aria-hidden="true" className="size-4" />
              </span>
              {configKind ? t(AGENT_CONFIG_TITLE_KEYS[configKind]) : t('agent.toolPermission.title')}
            </h2>
            {/* Live region stays mounted while idle so injecting the processing pill is announced */}
            <div role="status" aria-live="polite" className="ml-auto shrink-0">
              {isSubmitting ? (
                <div className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-1 font-medium text-[11px] text-muted-foreground">
                  <Loader2 aria-hidden="true" className="size-3 animate-spin" />
                  {t('message.processing')}
                </div>
              ) : null}
            </div>
          </>
        }
        input={
          acceptsReason
            ? {
                'aria-label': t('agent.toolPermission.reasonLabel'),
                placeholder: t('agent.toolPermission.reasonPlaceholder'),
                value: rejectionReason,
                disabled: isSubmitting,
                maxLength: 500,
                onChange: (event) =>
                  setRejectionDraft({ approvalId: request.approvalId, value: event.currentTarget.value }),
                onKeyDown: (event) => {
                  if (
                    event.nativeEvent.isComposing ||
                    event.keyCode === 229 ||
                    event.shiftKey ||
                    event.ctrlKey ||
                    event.metaKey ||
                    event.altKey ||
                    event.repeat
                  )
                    return
                  if (
                    (event.key === 'Enter' && (keyboardShortcuts || hasRejectionReason)) ||
                    (event.key === 'Escape' && keyboardShortcuts)
                  ) {
                    if (handlePermissionShortcut(event.key)) event.preventDefault()
                  }
                }
              }
            : undefined
        }
        actions={
          <ScrollArea
            ref={actionsRef}
            data-testid="permission-actions"
            data-layout={isStackedLocalLayout ? 'stacked' : 'inline'}
            className={isStackedLocalLayout ? 'max-h-[35vh] w-full' : 'max-w-full'}
            contentProps={{
              className: isStackedLocalLayout
                ? 'flex flex-col items-stretch gap-1.5'
                : 'flex flex-wrap items-end justify-end gap-2'
            }}>
            {orderedLocalOptions ? (
              orderedLocalOptions.map(({ option, buttonLabel }) => {
                const isPrimaryAllow = option === primaryAllowOption
                const isPrimaryReject = option === primaryRejectOption
                const isAllow = isAllowApprovalDecision(option.decision)
                const buttonTitle = option.warning
                  ? `${buttonLabel}\n${localizeApprovalWarning(option.warning, t)}`
                  : isStackedLocalLayout
                    ? buttonLabel
                    : undefined
                return (
                  <Button
                    key={option.optionId}
                    type="button"
                    title={buttonTitle}
                    variant={isPrimaryAllow ? 'emphasis' : isAllow ? 'secondary' : 'outline'}
                    className={cn(
                      isStackedLocalLayout
                        ? 'h-auto min-h-9 w-full min-w-0 max-w-full shrink justify-between gap-3 overflow-hidden whitespace-normal rounded-[12px] px-3 py-2 text-left'
                        : 'min-w-0 max-w-full'
                    )}
                    disabled={isAllow ? cannotApprove : isSubmitting}
                    onClick={() =>
                      isPrimaryReject
                        ? void deny()
                        : void respond(
                            {
                              match: request.match,
                              approved: isAllow,
                              updatedInput: { localPermissionOption: option.optionId }
                            },
                            isAllow ? 'approve' : 'deny'
                          )
                    }>
                    <span
                      className={cn(
                        isStackedLocalLayout
                          ? 'line-clamp-2 min-w-0 flex-1 break-words [overflow-wrap:anywhere]'
                          : 'truncate'
                      )}>
                      {buttonLabel}
                    </span>
                    {keyboardShortcuts && !hasRejectionReason && isPrimaryAllow && (
                      <Kbd aria-hidden="true" className="shrink-0 bg-current/10 text-current">
                        Enter
                      </Kbd>
                    )}
                    {keyboardShortcuts && isPrimaryReject && (
                      <Kbd aria-hidden="true" className="shrink-0 bg-muted text-muted-foreground">
                        {hasRejectionReason ? 'Enter' : 'Esc'}
                      </Kbd>
                    )}
                  </Button>
                )
              })
            ) : (
              <>
                <Button type="button" variant="outline" disabled={isSubmitting} onClick={() => void deny()}>
                  {t('agent.toolPermission.button.deny')}
                  {keyboardShortcuts && (
                    <Kbd aria-hidden="true" className="bg-muted text-muted-foreground">
                      {hasRejectionReason ? 'Enter' : 'Esc'}
                    </Kbd>
                  )}
                </Button>
                <Button type="button" variant="emphasis" disabled={cannotApprove} onClick={() => void approve()}>
                  {t(
                    request.commandPolicy
                      ? 'agent.toolPermission.button.allowOnce'
                      : 'agent.toolPermission.button.allow'
                  )}
                  {keyboardShortcuts && !hasRejectionReason && (
                    <Kbd aria-hidden="true" className="bg-current/10 text-current">
                      Enter
                    </Kbd>
                  )}
                </Button>
              </>
            )}
          </ScrollArea>
        }>
        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-1 text-muted-foreground text-xs">
          <span>{t('agent.toolPermission.source')}</span>
          {localPresetId && !request.source ? (
            <LocalAgentIcon presetId={localPresetId} size={16} glyphSize={14} className="shrink-0" />
          ) : (
            <Bot aria-hidden className="size-3.5 shrink-0" />
          )}
          {request.source ? (
            <>
              <span>{t('agent.toolPermission.subagent')}</span>
              {onOpenSource ? (
                <Button
                  type="button"
                  variant="link"
                  className="h-auto min-w-0 max-w-full justify-start gap-1 p-0 text-link text-xs"
                  onClick={() => onOpenSource(request.source!)}>
                  <span className="truncate">{request.source.title || t('agent.toolPermission.subagent')}</span>
                  <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" />
                </Button>
              ) : (
                <span className="min-w-0 break-words text-foreground">{request.source.title}</span>
              )}
              {request.source.isBackgrounded ? (
                <span className="rounded bg-muted px-1.5 py-0.5">{t('agent.toolPermission.background')}</span>
              ) : null}
            </>
          ) : (
            <span className="text-foreground">{agentName || t('common.agent')}</span>
          )}
          {subtitle ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="min-w-0 break-words">{subtitle}</span>
            </>
          ) : null}
        </div>
        {request.commandPolicy?.summary && !shellPreview ? (
          <p className="mt-2 px-1 text-sm break-words text-foreground" data-testid="permission-question">
            {request.commandPolicy.summary.text}
          </p>
        ) : null}
        {request.commandPolicy && shellPreview ? null : (
          <PermissionRiskSummary
            toolName={request.toolCall.identity.displayName}
            args={
              shellPreview
                ? {
                    ...(isPlainRecord(request.toolCall.input) ? request.toolCall.input : {}),
                    command: shellPreview.command
                  }
                : request.toolCall.input
            }
          />
        )}
        {shellPreview && request.commandPolicy?.summary ? (
          <SummarizedCommand
            key={request.approvalId}
            summary={request.commandPolicy.summary}
            command={shellPreview.command}
            cwd={shellPreview.cwd}
          />
        ) : shellPreview ? (
          <ShellCommandPreview command={shellPreview.command} cwd={shellPreview.cwd} />
        ) : (
          <div className="mt-2 overflow-hidden rounded-lg bg-muted/40" data-testid="permission-preview">
            <PermissionPreview
              toolCall={request.toolCall}
              configPreview={configKind ? { data: configPreview, failed: Boolean(configPreviewError) } : null}
            />
          </div>
        )}
        {request.commandPolicy && !request.commandPolicy.summary ? (
          <CommandPolicySummary
            policy={request.commandPolicy}
            command={shellPreview?.command}
            showCwd={!shellPreview?.cwd}
          />
        ) : null}

        {optionWarnings.length > 0 && (
          <div
            data-testid="permission-option-warnings"
            className="mt-2 space-y-1 rounded-[12px] border border-border bg-background px-3 py-2">
            {optionWarnings.map((warning) => (
              <p key={warning} className="flex items-start gap-1.5 text-warning-subtle-foreground text-xs leading-4">
                <TriangleAlert aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
                <span>{localizeApprovalWarning(warning, t)}</span>
              </p>
            ))}
          </div>
        )}
      </DecisionDock>
    </div>
  )
}
