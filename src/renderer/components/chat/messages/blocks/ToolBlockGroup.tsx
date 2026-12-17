import {
  Brain,
  CalendarDays,
  Database,
  FileSearch,
  FileText,
  GitBranchPlus,
  Globe,
  ImageIcon,
  ListChecks,
  type LucideIcon,
  Mail,
  Sparkles,
  SquareTerminal,
  ToolCase,
  Workflow,
  Wrench
} from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import { type CanonicalToolCall, getCanonicalToolDisplayTitle } from '@cherrystudio/agent-runtime/tools'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@cherrystudio/ui'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { useProjectionPart, useProjectionPartValue } from '@renderer/hooks/agent/useProjectionPart'
import { SESSION_CREATE_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { PROVIDER_WEB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_CUSTOM_TOOL_TYPE, stripCherryBuiltinPrefixes } from '@shared/ai/tools/cherryToolIdentity'
import type { CherryMessagePart } from '@shared/data/types/message'

import { useMessageDisclosureState } from '../hooks/useMessageDisclosureState'
import {
  genericCategoryIcon,
  getSubagentControlActionIcon,
  getSubagentControlActionLabelKey
} from '../tools/agent/agentToolIcons'
import ToolPartRenderer from '../tools/frame/ToolPartRenderer'
import { projectToolCall } from '../tools/model/projectToolCall'
import {
  isToolCallError,
  isToolCallTerminal,
  type ToolCallIdentity,
  type ToolCallView
} from '../tools/model/toolCallView'
import { AgentToolsType } from '../tools/shared/agentToolTypes'
import { toolPhaseToStatus, type ToolStatus } from '../tools/shared/GenericTools'
import ToolHeader, { getReadableToolActivity } from '../tools/ToolHeader'
import { type ToolRenderItem } from '../tools/toolResponse'
import BlockErrorFallback from './BlockErrorFallback'
import { MessageDisclosure } from './MessageDisclosure'
import { PartsContext, PartsProvider, ToolPartScopeProvider, useMessagePartsScopeId } from './MessagePartsContext'
import { PlaceholderShimmerText } from './PlaceholderShimmerText'
import {
  digestToolItems,
  foldToolItems,
  formatExploreFoldTitle,
  formatToolGroupDigest,
  getDigestEditCount,
  getDigestReadCount,
  getToolIntent,
  hasToolIntent as hasToolIntentFromDigest,
  isToolItemError,
  type ToolGroupDigest
} from './toolGroupDigest'
import { useMinimumDisplayDuration } from './useMinimumDisplayDuration'
import { useScrollAnchor } from './useScrollAnchor'

// ============ Types & Helpers ============

function isToolGroupItemCompleted(view: ToolCallView): boolean {
  return isToolCallTerminal(view)
}

// Get effective UI status for an item
function getItemEffectiveStatus(item: ToolRenderItem): ToolStatus {
  return toolPhaseToStatus(item.view.execution.phase)
}

// ============ Sub-Components ============

const LIVE_HEADER_MIN_DURATION_MS = 1200

type ToolHeaderCandidate =
  | { key: string; kind: 'summary'; label: React.ReactNode }
  | { key: string; kind: 'activity'; label: React.ReactNode }
  | { key: string; kind: 'tool'; item: ToolRenderItem; status: ToolStatus; waitingCount?: number }

function getToolHeaderCandidateKey(candidate: ToolHeaderCandidate): string {
  return candidate.key
}

const TOOL_GROUP_ICON_BY_CANONICAL_KIND: Partial<Record<CanonicalToolCall['kind'], LucideIcon>> = {
  read: FileText,
  write: FileText,
  edit: FileText,
  multi_edit: FileText,
  grep: FileSearch,
  glob: FileSearch,
  shell: SquareTerminal,
  shell_output: SquareTerminal,
  web_search: Globe,
  web_fetch: Globe,
  subagent: Sparkles,
  skill: ToolCase,
  todo_write: ListChecks,
  exit_plan_mode: ListChecks,
  task_control: ListChecks
}

const TOOL_GROUP_ICON_BY_NAME: Record<string, LucideIcon> = {
  [SESSION_CREATE_TOOL_NAME]: GitBranchPlus,
  [AgentToolsType.Agent]: Sparkles,
  [AgentToolsType.Bash]: SquareTerminal,
  [AgentToolsType.BashOutput]: SquareTerminal,
  [AgentToolsType.Edit]: FileText,
  [AgentToolsType.Glob]: FileSearch,
  [AgentToolsType.Grep]: FileSearch,
  [AgentToolsType.ListMcpResources]: FileSearch,
  [AgentToolsType.MultiEdit]: FileText,
  [AgentToolsType.NotebookEdit]: FileText,
  [AgentToolsType.Read]: FileText,
  [AgentToolsType.ReadMcpResource]: FileSearch,
  [AgentToolsType.Search]: FileSearch,
  [AgentToolsType.Skill]: ToolCase,
  [AgentToolsType.Task]: ListChecks,
  [AgentToolsType.TaskCreate]: ListChecks,
  [AgentToolsType.TaskGet]: ListChecks,
  [AgentToolsType.TaskList]: ListChecks,
  [AgentToolsType.TaskOutput]: ListChecks,
  [AgentToolsType.TaskStop]: ListChecks,
  [AgentToolsType.TaskUpdate]: ListChecks,
  [AgentToolsType.TodoWrite]: ListChecks,
  [AgentToolsType.ToolSearch]: FileSearch,
  [AgentToolsType.WebFetch]: Globe,
  [AgentToolsType.WebSearch]: Globe,
  [PROVIDER_WEB_SEARCH_TOOL_NAME]: Globe,
  [AgentToolsType.Workflow]: Workflow,
  [AgentToolsType.Write]: FileText
}
const TOOL_GROUP_ICON_CLASS_NAME =
  'size-3.5 text-foreground-tertiary transition-colors duration-150 group-hover/tool-group-trigger:text-foreground'
const TOOL_GROUP_THINKING_ICON = <Brain aria-hidden="true" className={TOOL_GROUP_ICON_CLASS_NAME} />

type ToolGroupTool = ToolCallIdentity
type McpActivityAction = 'analyze' | 'create' | 'delete' | 'execute' | 'modify' | 'search' | 'send' | 'view'
type McpActivityTarget =
  | 'calendar'
  | 'data'
  | 'documentFiles'
  | 'email'
  | 'imageFiles'
  | 'relatedContent'
  | 'taskList'
  | 'webPage'
  | 'webSearch'

interface McpToolGroupPresentation {
  action?: McpActivityAction
  icon: LucideIcon
  target?: McpActivityTarget
}

const MCP_LABEL_KEYS_BY_ACTION: Record<McpActivityAction, [inactive: string, active: string]> = {
  analyze: ['message.tools.activity.analyze', 'message.tools.activity.analyzing'],
  create: ['message.tools.activity.create', 'message.tools.activity.creating'],
  delete: ['message.tools.activity.delete', 'message.tools.activity.deleting'],
  execute: ['message.tools.activity.executeCommand', 'message.tools.activity.executingCommand'],
  modify: ['message.tools.activity.modify', 'message.tools.activity.modifying'],
  search: ['message.tools.activity.search', 'message.tools.activity.searching'],
  send: ['message.tools.activity.send', 'message.tools.activity.sending'],
  view: ['message.tools.activity.view', 'message.tools.activity.viewing']
}
const mcpTargetKeys: Record<McpActivityTarget, string> = {
  calendar: 'message.tools.activity.calendar',
  data: 'message.tools.activity.data',
  documentFiles: 'message.tools.activity.documentFiles',
  email: 'message.tools.activity.email',
  imageFiles: 'message.tools.activity.imageFiles',
  relatedContent: 'message.tools.activity.relatedContent',
  taskList: 'message.tools.activity.taskList',
  webPage: 'message.tools.activity.webPage',
  webSearch: 'message.tools.activity.webSearch'
}
const MCP_ANALYZE_PATTERN = /_(?:analyze|inspect|summarize)_/
const MCP_CALENDAR_PATTERN = /_(?:calendar|event|schedule)_/
const MCP_CREATE_PATTERN = /_(?:create|insert|new)_/
const MCP_DATA_PATTERN = /_(?:database|dataset|record|sql|table)_/
const MCP_DELETE_PATTERN = /_(?:delete|remove)_/
const MCP_DOCUMENT_PATTERN = /_(?:document|file|markdown|pdf)_/
const MCP_EMAIL_PATTERN = /_(?:mail|email|message)_/
const MCP_EXECUTE_PATTERN = /_(?:call|execute|invoke|run)_/
const MCP_IMAGE_PATTERN = /_(?:image|photo|picture)_/
const MCP_MODIFY_PATTERN = /_(?:edit|patch|update|write)_/
const MCP_SEARCH_PATTERN = /_(?:find|query|search)_/
const MCP_SEND_PATTERN = /_(?:publish|send|upload)_/
const MCP_TASK_PATTERN = /_(?:tasks?|todos?)_/
const MCP_VIEW_PATTERN = /_(?:fetch|get|list|read|view)_/
const MCP_WEB_PATTERN = /_(?:browser|fetch_markdown|http|url|web|website)_/

function normalizeToolSemanticText(value: string): string {
  return `_${value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')}_`
}

function getMcpRuntimeAction(args: unknown): McpActivityAction | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined

  const action = 'action' in args && typeof args.action === 'string' ? normalizeToolSemanticText(args.action) : ''
  if (MCP_DELETE_PATTERN.test(action)) return 'delete'
  if (MCP_CREATE_PATTERN.test(action) || action === '_add_') return 'create'
  if (MCP_MODIFY_PATTERN.test(action)) return 'modify'
  if (MCP_SEND_PATTERN.test(action)) return 'send'
  if (MCP_ANALYZE_PATTERN.test(action)) return 'analyze'
  if (MCP_SEARCH_PATTERN.test(action)) return 'search'
  if (MCP_VIEW_PATTERN.test(action)) return 'view'
  if (MCP_EXECUTE_PATTERN.test(action)) return 'execute'
  return undefined
}

function getMcpToolGroupPresentation(
  tool: ToolGroupTool | undefined,
  args?: unknown
): McpToolGroupPresentation | undefined {
  if (
    !tool ||
    (tool.toolType !== 'mcp' && !tool.wireName.startsWith('mcp__') && !tool.displayName.startsWith('mcp__'))
  ) {
    return undefined
  }

  const serverName = tool.mcp?.serverName ?? ''
  const serverId = tool.mcp?.serverId ?? ''
  const identityText = normalizeToolSemanticText(`${serverName} ${serverId} ${tool.wireName} ${tool.displayName}`)
  const targetText = normalizeToolSemanticText(
    `${serverName} ${serverId} ${tool.wireName} ${tool.displayName} ${tool.mcp?.description ?? ''}`
  )

  let target: McpActivityTarget | undefined
  let icon: LucideIcon = Sparkles
  if (MCP_EMAIL_PATTERN.test(targetText)) {
    target = 'email'
    icon = Mail
  } else if (MCP_CALENDAR_PATTERN.test(targetText)) {
    target = 'calendar'
    icon = CalendarDays
  } else if (MCP_DATA_PATTERN.test(targetText)) {
    target = 'data'
    icon = Database
  } else if (MCP_IMAGE_PATTERN.test(targetText)) {
    target = 'imageFiles'
    icon = ImageIcon
  } else if (MCP_TASK_PATTERN.test(targetText)) {
    target = 'taskList'
    icon = ListChecks
  } else if (MCP_WEB_PATTERN.test(targetText)) {
    target = MCP_SEARCH_PATTERN.test(targetText) ? 'webSearch' : 'webPage'
    icon = Globe
  } else if (MCP_DOCUMENT_PATTERN.test(targetText)) {
    target = 'documentFiles'
    icon = FileText
  }

  let action = getMcpRuntimeAction(args)
  if (!action) {
    if (MCP_DELETE_PATTERN.test(identityText)) action = 'delete'
    else if (MCP_CREATE_PATTERN.test(identityText)) action = 'create'
    else if (MCP_MODIFY_PATTERN.test(identityText)) action = 'modify'
    else if (MCP_SEND_PATTERN.test(identityText)) action = 'send'
    else if (MCP_ANALYZE_PATTERN.test(identityText)) action = 'analyze'
    else if (MCP_SEARCH_PATTERN.test(identityText)) action = 'search'
    else if (MCP_VIEW_PATTERN.test(identityText)) action = 'view'
    else if (MCP_EXECUTE_PATTERN.test(identityText)) action = 'execute'
  }

  if (icon === Sparkles) {
    if (action === 'search') icon = FileSearch
    else if (action === 'execute') icon = SquareTerminal
    else if (action === 'create' || action === 'delete' || action === 'modify') icon = FileText
  }

  return { action, icon, target: target ?? (action ? 'relatedContent' : undefined) }
}

export function getToolGroupIcon(
  tool: ToolGroupTool | undefined,
  toolArguments?: unknown,
  canonicalTool?: CanonicalToolCall
): LucideIcon {
  if (canonicalTool?.kind === 'subagent_control') {
    return getSubagentControlActionIcon(canonicalTool.action)
  }
  if (canonicalTool?.kind === 'custom') {
    if (canonicalTool.customType === CHERRY_CUSTOM_TOOL_TYPE.SESSION_CREATE) {
      return GitBranchPlus
    }
    if (canonicalTool.customType === 'claude:workflow') {
      return Workflow
    }
    if (canonicalTool.customType === 'claude:notebook_edit') {
      return FileText
    }
    return genericCategoryIcon(canonicalTool.fallback.category)
  }
  if (canonicalTool?.kind === 'generic') {
    return genericCategoryIcon(canonicalTool.category)
  }
  if (canonicalTool) {
    const canonicalIcon = TOOL_GROUP_ICON_BY_CANONICAL_KIND[canonicalTool.kind]
    if (canonicalIcon) return canonicalIcon
  }
  const mappedIcon =
    tool &&
    (TOOL_GROUP_ICON_BY_NAME[tool.displayName] ??
      TOOL_GROUP_ICON_BY_NAME[tool.wireName] ??
      TOOL_GROUP_ICON_BY_NAME[stripCherryBuiltinPrefixes(tool.wireName)])
  if (mappedIcon) {
    return mappedIcon
  }
  return getMcpToolGroupPresentation(tool, toolArguments)?.icon || Wrench
}

function ToolGroupContentIcon({
  tool,
  toolArguments,
  canonicalTool
}: {
  tool?: ToolGroupTool
  toolArguments?: unknown
  canonicalTool?: CanonicalToolCall
}) {
  const Icon = getToolGroupIcon(tool, toolArguments, canonicalTool)
  return <Icon aria-hidden="true" className={TOOL_GROUP_ICON_CLASS_NAME} />
}

function getActivityCandidateKey(label: React.ReactNode): string {
  return typeof label === 'string' || typeof label === 'number' ? `activity:${label}` : 'activity'
}

function isErrorHeaderCandidate(candidate: ToolHeaderCandidate): boolean {
  return candidate.kind === 'tool' && (candidate.status === 'error' || isToolCallError(candidate.item.view))
}

function shouldBypassHeaderStabilization(
  currentCandidate: ToolHeaderCandidate,
  nextCandidate: ToolHeaderCandidate
): boolean {
  return (
    (nextCandidate.kind === 'tool' && nextCandidate.status === 'waiting') ||
    isErrorHeaderCandidate(nextCandidate) ||
    isErrorHeaderCandidate(currentCandidate)
  )
}

function DigestSummaryIcon({
  digest,
  tool,
  toolArguments,
  canonicalTool
}: {
  digest: ToolGroupDigest
  tool?: ToolGroupTool
  toolArguments?: unknown
  canonicalTool?: CanonicalToolCall
}) {
  if (digest.visibleCount > 1 || (digest.visibleCount === 0 && digest.planCount > 0)) {
    let Icon: LucideIcon | undefined
    if (getDigestEditCount(digest) > 0) Icon = FileText
    else if (digest.shellCount > 0) Icon = SquareTerminal
    else if (getDigestReadCount(digest) > 0 || digest.searchCount > 0) Icon = FileSearch
    else if (digest.webCount > 0) Icon = Globe
    else if (digest.subagentCount > 0) Icon = Sparkles
    else if (digest.planCount > 0 && digest.visibleCount === 0) Icon = ListChecks
    if (Icon) return <Icon aria-hidden="true" className={TOOL_GROUP_ICON_CLASS_NAME} />
  }
  return <ToolGroupContentIcon tool={tool} toolArguments={toolArguments} canonicalTool={canonicalTool} />
}

interface ToolBlockGroupHeaderContentProps {
  items: ToolRenderItem[]
  count?: number
  digest?: ToolGroupDigest
  activityLabel?: React.ReactNode
  activityIcon?: React.ReactNode
  elapsedText?: React.ReactNode
  summary?: React.ReactNode
  suppressErrorBadge?: boolean
  isLiveProgress?: boolean
  preferSummary?: boolean
  semanticToolTitle?: boolean
  showContentIcon?: boolean
  showLatestWhenComplete?: boolean
  summaryIcon?: React.ReactNode
}

function getMcpToolGroupActivity(
  presentation: McpToolGroupPresentation,
  isActive: boolean,
  t: ReturnType<typeof useTranslation>['t']
) {
  if (!presentation.action) {
    return { label: t(isActive ? 'message.tools.activity.usingExtension' : 'message.tools.activity.usedExtension') }
  }

  const [inactiveLabelKey, activeLabelKey] = MCP_LABEL_KEYS_BY_ACTION[presentation.action]
  return {
    label: t(isActive ? activeLabelKey : inactiveLabelKey),
    description: presentation.target ? t(mcpTargetKeys[presentation.target]) : undefined
  }
}

export { hasToolIntentFromDigest as hasToolIntent }

export function getToolGroupSemanticTitle(
  view: ToolCallView,
  status: ToolStatus,
  t: ReturnType<typeof useTranslation>['t']
) {
  return getToolTitle(view, status, t, true)
}

function getToolTitle(
  view: ToolCallView,
  status: ToolStatus,
  t: ReturnType<typeof useTranslation>['t'],
  withIntent: boolean
) {
  if (view.canonical?.kind === 'subagent_control') {
    const sc = view.canonical
    const label = t(getSubagentControlActionLabelKey(sc.action))
    const preview =
      sc.targetLabel?.trim() ||
      sc.message
        ?.split(/\r?\n/)
        .find((line) => line.trim())
        ?.trim()
    return preview ? `${label} · ${preview}` : label
  }
  const canonicalTitle = view.canonical ? getCanonicalToolDisplayTitle(view.canonical) : undefined
  if (canonicalTitle) return canonicalTitle

  const isActive = status === 'invoking' || status === 'streaming' || status === 'waiting'
  const mcpPresentation = getMcpToolGroupPresentation(view.identity, view.input)
  if (mcpPresentation && status === 'error') return t('message.tools.activity.extensionFailed')
  const intent = withIntent ? getToolIntent(view.input) : undefined
  if (intent) return intent

  const activity =
    getReadableToolActivity(view.identity.displayName, view.input, isActive, t) ??
    (mcpPresentation ? getMcpToolGroupActivity(mcpPresentation, isActive, t) : undefined)
  if (!activity) return t(isActive ? 'message.processing' : 'message.tools.processed')
  if (!activity.description) return activity.label

  return activity.description.toLocaleLowerCase().includes(activity.label.toLocaleLowerCase())
    ? activity.description
    : `${activity.label} ${activity.description}`
}

export function getToolFoldTitle(item: ToolRenderItem, t: ReturnType<typeof useTranslation>['t']) {
  return getToolTitle(item.view, 'done', t, false)
}

function getSemanticToolTitle(
  candidate: Extract<ToolHeaderCandidate, { kind: 'tool' }>,
  t: ReturnType<typeof useTranslation>['t']
) {
  const title = getToolGroupSemanticTitle(candidate.item.view, candidate.status, t)
  if (candidate.status !== 'waiting') return title
  const waitingPrefix =
    (candidate.waitingCount ?? 1) > 1
      ? t('message.tools.digest.waitingApprovalCount', { count: candidate.waitingCount })
      : t('message.tools.digest.waitingApproval')
  return `${waitingPrefix} · ${title}`
}

function renderToolGroupHeaderRow({
  content,
  icon,
  errorLabel,
  elapsedText
}: {
  content: React.ReactNode
  icon?: React.ReactNode
  errorLabel?: React.ReactNode
  elapsedText?: React.ReactNode
}) {
  return (
    <div className="flex max-w-full min-w-0 items-center gap-1.5 overflow-hidden text-[13px]">
      {icon && (
        <span
          aria-hidden="true"
          className="flex size-3.5 shrink-0 items-center justify-center text-foreground-tertiary transition-colors duration-150 group-hover/tool-group-trigger:text-foreground"
          data-testid="tool-group-content-icon">
          {icon}
        </span>
      )}
      <div className="min-w-0 overflow-hidden">{content}</div>
      {errorLabel && (
        <>
          <span aria-hidden="true" className="shrink-0 text-foreground-tertiary">
            ·
          </span>
          <span data-testid="tool-group-error-badge" className="shrink-0 whitespace-nowrap text-destructive">
            {errorLabel}
          </span>
        </>
      )}
      {elapsedText && (
        <>
          <span aria-hidden="true" className="shrink-0 text-foreground-tertiary">
            ·
          </span>
          <span className="shrink-0 whitespace-nowrap text-muted-foreground transition-colors duration-150 group-hover/tool-group-trigger:text-foreground">
            {elapsedText}
          </span>
        </>
      )}
    </div>
  )
}

const DynamicToolBlockGroupHeaderContent = React.memo(
  ({
    items,
    count = items.length,
    digest: digestProp,
    activityLabel,
    activityIcon,
    elapsedText,
    summary,
    suppressErrorBadge,
    isLiveProgress,
    preferSummary,
    semanticToolTitle,
    showContentIcon,
    summaryIcon,
    showLatestWhenComplete
  }: ToolBlockGroupHeaderContentProps) => {
    const { t } = useTranslation()
    const computedDigest = React.useMemo(() => digestProp ?? digestToolItems(items), [digestProp, items])
    const digestSummary = React.useMemo(() => formatToolGroupDigest(computedDigest, t), [computedDigest, t])
    const fallbackLabel = summary ?? t('message.tools.groupHeader', { count })
    const nextCandidate = React.useMemo<ToolHeaderCandidate>(() => {
      if (preferSummary) {
        return { key: `summary:${String(fallbackLabel)}`, kind: 'summary', label: fallbackLabel }
      }

      let lastWaitingItem: ToolRenderItem | undefined
      let waitingCount = 0
      let lastRunningItem: ToolRenderItem | undefined
      let lastRunningStatus: 'invoking' | 'streaming' | undefined
      for (const item of items) {
        const status = getItemEffectiveStatus(item)
        if (status === 'waiting') {
          lastWaitingItem = item
          waitingCount += 1
        } else if (status === 'invoking' || status === 'streaming') {
          lastRunningItem = item
          lastRunningStatus = status
        }
      }

      if (
        !lastWaitingItem &&
        computedDigest.waitingItem &&
        getItemEffectiveStatus(computedDigest.waitingItem) === 'waiting'
      ) {
        lastWaitingItem = computedDigest.waitingItem
        waitingCount = Math.max(1, computedDigest.waitingCount)
      }
      if (lastWaitingItem) {
        return {
          key: `${lastWaitingItem.id}:waiting:${waitingCount}`,
          kind: 'tool',
          item: lastWaitingItem,
          status: 'waiting',
          waitingCount
        }
      }

      if (!lastRunningItem && computedDigest.runningItem) {
        const status = getItemEffectiveStatus(computedDigest.runningItem)
        if (status === 'invoking' || status === 'streaming') {
          lastRunningItem = computedDigest.runningItem
          lastRunningStatus = status
        }
      }
      if (lastRunningItem && lastRunningStatus) {
        return {
          key: `${lastRunningItem.id}:${lastRunningStatus}`,
          kind: 'tool',
          item: lastRunningItem,
          status: lastRunningStatus
        }
      }

      if (activityLabel) {
        return { key: getActivityCandidateKey(activityLabel), kind: 'activity', label: activityLabel }
      }

      const latestItem = items.at(-1)
      if (isLiveProgress && showLatestWhenComplete && latestItem && isToolItemError(latestItem.view)) {
        return { key: `${latestItem.id}:error`, kind: 'tool', item: latestItem, status: 'error' }
      }

      if (showLatestWhenComplete && latestItem && hasToolIntentFromDigest(latestItem)) {
        const effectiveStatus = getItemEffectiveStatus(latestItem)
        const latestStatus = isToolCallError(latestItem.view) ? 'error' : effectiveStatus
        return { key: `${latestItem.id}:${latestStatus}`, kind: 'tool', item: latestItem, status: latestStatus }
      }

      if (
        (showLatestWhenComplete || !isLiveProgress) &&
        ((computedDigest.visibleCount >= 2 && digestSummary.summary) ||
          (computedDigest.visibleCount === 0 && computedDigest.planCount > 0 && digestSummary.summary))
      ) {
        const digestLabel = digestSummary.summary
        if (digestLabel) {
          return {
            key: `digest:${digestLabel}:${digestSummary.errorLabel ?? ''}`,
            kind: 'summary',
            label: digestLabel
          }
        }
      }

      if (
        computedDigest.visibleCount === 1 &&
        computedDigest.firstVisibleItem &&
        (showLatestWhenComplete || !isLiveProgress)
      ) {
        const onlyItem = computedDigest.firstVisibleItem
        const effectiveStatus = getItemEffectiveStatus(onlyItem)
        const onlyStatus = isToolCallError(onlyItem.view) ? 'error' : effectiveStatus
        return { key: `${onlyItem.id}:${onlyStatus}`, kind: 'tool', item: onlyItem, status: onlyStatus }
      }

      if (showLatestWhenComplete && latestItem) {
        const effectiveStatus = getItemEffectiveStatus(latestItem)
        const latestStatus = isToolCallError(latestItem.view) ? 'error' : effectiveStatus
        return { key: `${latestItem.id}:${latestStatus}`, kind: 'tool', item: latestItem, status: latestStatus }
      }

      return { key: `summary:${String(fallbackLabel)}`, kind: 'summary', label: fallbackLabel }
    }, [
      activityLabel,
      computedDigest,
      digestSummary,
      fallbackLabel,
      isLiveProgress,
      items,
      preferSummary,
      showLatestWhenComplete
    ])
    const displayCandidate = useMinimumDisplayDuration(nextCandidate, {
      enabled: isLiveProgress,
      getKey: getToolHeaderCandidateKey,
      minimumDurationMs: LIVE_HEADER_MIN_DURATION_MS,
      shouldBypass: shouldBypassHeaderStabilization
    })
    const errorBadge = !suppressErrorBadge && !isLiveProgress ? digestSummary.errorLabel : undefined
    const renderSemanticTitle = (
      title: React.ReactNode,
      icon?: React.ReactNode,
      key?: React.Key,
      shimmer = isLiveProgress
    ) => {
      const titleClassName =
        'block truncate font-normal text-foreground-tertiary transition-colors duration-150 group-hover/tool-group-trigger:text-foreground'
      return renderToolGroupHeaderRow({
        content: (
          <div className="flex max-w-full min-w-0 items-center gap-1.5 overflow-hidden text-[13px]" key={key}>
            {shimmer ? (
              <PlaceholderShimmerText className={titleClassName}>{title}</PlaceholderShimmerText>
            ) : (
              <span className={titleClassName}>{title}</span>
            )}
          </div>
        ),
        icon,
        errorLabel: errorBadge,
        elapsedText
      })
    }

    const latestTool = (computedDigest.lastVisibleItem ?? items.at(-1))?.view
    const latestToolIcon = showContentIcon ? (
      <DigestSummaryIcon
        digest={computedDigest}
        tool={latestTool?.identity}
        toolArguments={latestTool?.input}
        canonicalTool={latestTool?.canonical}
      />
    ) : undefined

    if (displayCandidate.kind === 'summary') {
      const summaryClassName =
        'truncate font-normal text-foreground-tertiary transition-colors duration-150 group-hover/tool-group-trigger:text-foreground'
      return renderToolGroupHeaderRow({
        content: (
          <div className="flex min-w-0 items-center text-[13px]">
            {isLiveProgress ? (
              <PlaceholderShimmerText className={summaryClassName}>{displayCandidate.label}</PlaceholderShimmerText>
            ) : (
              <span className={summaryClassName}>{displayCandidate.label}</span>
            )}
          </div>
        ),
        icon: summaryIcon ?? latestToolIcon,
        errorLabel: errorBadge,
        elapsedText
      })
    }

    if (displayCandidate.kind === 'activity') {
      if (semanticToolTitle) return renderSemanticTitle(displayCandidate.label, activityIcon ?? latestToolIcon)

      return renderToolGroupHeaderRow({
        content: (
          <div className="flex min-w-0 items-center text-[13px]">
            <PlaceholderShimmerText className="truncate font-normal text-foreground-tertiary transition-colors duration-150 group-hover/tool-group-trigger:text-foreground">
              {displayCandidate.label}
            </PlaceholderShimmerText>
          </div>
        ),
        errorLabel: errorBadge,
        elapsedText
      })
    }

    if (semanticToolTitle) {
      const title = getSemanticToolTitle(displayCandidate, t)
      const icon = showContentIcon ? (
        <ToolGroupContentIcon
          tool={displayCandidate.item.view.identity}
          toolArguments={displayCandidate.item.view.input}
          canonicalTool={displayCandidate.item.view.canonical}
        />
      ) : undefined
      return renderSemanticTitle(
        title,
        icon,
        displayCandidate.item.id,
        isLiveProgress && displayCandidate.status !== 'waiting'
      )
    }

    return renderToolGroupHeaderRow({
      content: (
        <div className="max-w-full min-w-0 overflow-hidden" key={displayCandidate.item.id}>
          <ToolHeader
            view={displayCandidate.item.view}
            variant="collapse-label"
            status={displayCandidate.status}
            shimmer={isLiveProgress && displayCandidate.status !== 'waiting'}
          />
        </div>
      ),
      errorLabel: errorBadge,
      elapsedText
    })
  }
)
DynamicToolBlockGroupHeaderContent.displayName = 'DynamicToolBlockGroupHeaderContent'

export const ToolBlockGroupHeaderContent = React.memo((props: ToolBlockGroupHeaderContentProps) => {
  const { t } = useTranslation()
  const {
    activityLabel,
    digest,
    elapsedText,
    items,
    count = digest?.total ?? items.length,
    isLiveProgress,
    preferSummary,
    showContentIcon,
    showLatestWhenComplete,
    summary,
    summaryIcon,
    suppressErrorBadge
  } = props
  const allCompleted = items.every((item) => isToolGroupItemCompleted(item.view))
  const fallbackLabel = summary ?? t('message.tools.groupHeader', { count })

  if (preferSummary || (allCompleted && !showLatestWhenComplete && !activityLabel && !digest && items.length === 0)) {
    const errorCount = digest?.errorCount ?? 0
    const errorLabel =
      !suppressErrorBadge && !isLiveProgress && errorCount > 0
        ? t('message.tools.digest.failedCount', { count: errorCount })
        : undefined
    const lastTool = items.at(-1)?.view
    return renderToolGroupHeaderRow({
      content: (
        <div className="flex min-w-0 items-center text-[13px]">
          <span className="truncate font-normal text-foreground-tertiary transition-colors duration-150 group-hover/tool-group-trigger:text-foreground">
            {fallbackLabel}
          </span>
        </div>
      ),
      icon:
        summaryIcon ??
        (showContentIcon ? (
          <ToolGroupContentIcon
            tool={lastTool?.identity}
            toolArguments={lastTool?.input}
            canonicalTool={lastTool?.canonical}
          />
        ) : undefined),
      errorLabel,
      elapsedText
    })
  }

  return <DynamicToolBlockGroupHeaderContent {...props} />
})
ToolBlockGroupHeaderContent.displayName = 'ToolBlockGroupHeaderContent'

// Component for tool list content with auto-scroll
interface ToolBlockGroupContentProps {
  items: ToolRenderItem[]
  scrollRef?: React.RefObject<HTMLDivElement | null>
  /** Unwrap a lone top-level explore fold when an outer collapsible group already summarizes it. */
  flattenSingleExploreFold?: boolean
}

export const ToolBlockGroupRow = React.memo(function ToolBlockGroupRow({ item }: { item: ToolRenderItem }) {
  const intent = getToolIntent(item.view.input)
  return (
    <div data-block-id={item.id} className="w-full">
      {/* Read like the narration other models write between calls, above the call it explains. */}
      {intent && (
        <p data-testid="tool-intent" className="mb-2 leading-relaxed text-foreground">
          {intent}
        </p>
      )}
      <ErrorBoundary fallbackComponent={BlockErrorFallback}>
        <ScopedToolItem item={item} />
      </ErrorBoundary>
    </div>
  )
})

export const ExploreToolFold = React.memo(function ExploreToolFold({
  digest,
  firstItem,
  children
}: {
  digest: ToolGroupDigest
  firstItem: ToolRenderItem
  children: React.ReactNode
}) {
  const { t } = useTranslation()
  const title = formatExploreFoldTitle(digest, t)

  return (
    <MessageDisclosure.Root
      disclosureKey={`explore:${firstItem.view.identity.toolCallId || firstItem.id}`}
      defaultExpanded={false}
      settleAfterMs={220}
      className="group/explore-tool-fold"
      data-testid="explore-tool-fold">
      <MessageDisclosure.Header>
        <MessageDisclosure.Trigger
          chevron="hover"
          data-testid="explore-tool-fold-trigger"
          className="group/tool-group-trigger h-auto w-fit flex-none justify-start rounded bg-transparent px-0 font-normal shadow-none select-none">
          <div className="flex min-w-0 items-center gap-1.5 overflow-hidden text-[13px]">
            <span
              aria-hidden="true"
              className="flex size-3.5 shrink-0 items-center justify-center text-foreground-tertiary transition-colors duration-150 group-hover/tool-group-trigger:text-foreground">
              <FileSearch aria-hidden="true" className={TOOL_GROUP_ICON_CLASS_NAME} />
            </span>
            <span className="truncate font-normal text-foreground-tertiary transition-colors duration-150 group-hover/tool-group-trigger:text-foreground">
              {title}
            </span>
          </div>
        </MessageDisclosure.Trigger>
      </MessageDisclosure.Header>
      <MessageDisclosure.Content lazy data-testid="explore-tool-fold-content" className="pt-2">
        <div className="flex w-full flex-col gap-2 border-l border-border/60 pl-3">{children}</div>
      </MessageDisclosure.Content>
    </MessageDisclosure.Root>
  )
})
ExploreToolFold.displayName = 'ExploreToolFold'

export const ToolBlockGroupContent = React.memo(
  ({ items, scrollRef, flattenSingleExploreFold = false }: ToolBlockGroupContentProps) => {
    const { t } = useTranslation()
    const folds = React.useMemo(
      () =>
        foldToolItems(items, {
          getIntentTitle: (item) => (hasToolIntentFromDigest(item) ? getToolFoldTitle(item, t) : undefined)
        }),
      [items, t]
    )
    if (flattenSingleExploreFold && folds.length === 1 && folds[0].kind === 'explore') {
      return (
        <div ref={scrollRef} className="tool-block-group-content flex w-full flex-col gap-2">
          {folds[0].items.map((item) => (
            <ToolBlockGroupRow key={item.id} item={item} />
          ))}
        </div>
      )
    }
    return (
      <div ref={scrollRef} className="tool-block-group-content flex w-full flex-col gap-2">
        {folds.map((fold) => {
          if (fold.kind === 'single') {
            return <ToolBlockGroupRow key={fold.key} item={fold.item} />
          }
          if (fold.kind === 'explore') {
            return (
              <ExploreToolFold key={fold.key} digest={fold.digest} firstItem={fold.items[0]}>
                {fold.items.map((item) => (
                  <ToolBlockGroupRow key={item.id} item={item} />
                ))}
              </ExploreToolFold>
            )
          }
          return (
            <ToolBlockGroup key={fold.key} items={fold.items} title={fold.title}>
              <div className="flex w-full flex-col gap-2">
                {fold.items.map((item) => (
                  <ToolBlockGroupRow key={item.id} item={item} />
                ))}
              </div>
            </ToolBlockGroup>
          )
        })}
      </div>
    )
  }
)
ToolBlockGroupContent.displayName = 'ToolBlockGroupContent'

const ScopedToolItem = React.memo(function ScopedToolItem({ item }: { item: ToolRenderItem }) {
  const messageId = useMessagePartsScopeId()
  const part = useProjectionPart(item.id, item.part)
  const view = part && part !== item.part ? (projectToolCall(part, item.id) ?? item.view) : item.view
  return (
    <ToolPartScopeProvider messageId={messageId} part={part}>
      <ToolPartRenderer view={view} />
    </ToolPartScopeProvider>
  )
})

const isStreamingThought = (part: CherryMessagePart | undefined) =>
  part?.type === 'reasoning' && part.state === 'streaming'

export interface ToolGroupSummary {
  candidates: ToolRenderItem[]
  count: number
  digest?: ToolGroupDigest
}
type ToolBlockGroupProps = {
  children?: React.ReactNode
  defaultExpanded?: boolean
  isLiveProgress?: boolean
  thinkingPart?: { part: CherryMessagePart; partId?: string }
  title?: string
} & (
  | { items: ToolRenderItem[]; header?: never }
  | { header: ToolGroupSummary; items?: never; children: React.ReactNode }
)

const ToolGroupPartsBoundary = React.memo(
  ({ allItemsCompleted, children }: { allItemsCompleted: boolean; children: React.ReactNode }) => {
    const partsMap = allItemsCompleted ? null : React.use(PartsContext)
    return <PartsProvider value={partsMap}>{children}</PartsProvider>
  }
)
ToolGroupPartsBoundary.displayName = 'ToolGroupPartsBoundary'

/** A nested, independently collapsible group of adjacent tool calls. */
export const ToolBlockGroup = React.memo(
  ({
    children,
    defaultExpanded = false,
    isLiveProgress: isLiveProgressProp,
    thinkingPart,
    items: allItems,
    header,
    title
  }: ToolBlockGroupProps) => {
    const items = header ? header.candidates : allItems
    const isThinking = useProjectionPartValue(thinkingPart?.partId, thinkingPart?.part, isStreamingThought)
    const { t } = useTranslation()
    // A fold can start at its parent group's first call, so it keeps its own disclosure key.
    const [isExpanded, setIsExpanded] = useMessageDisclosureState(
      items[0]
        ? `${title ? 'tool-fold' : 'tool-group'}:${items[0].view.identity.toolCallId || items[0].id}`
        : undefined,
      defaultExpanded
    )
    const { anchorRef, withScrollAnchor } = useScrollAnchor<HTMLDivElement>()
    const allItemsCompleted = items.every((item) => isToolGroupItemCompleted(item.view))
    const isLiveProgress = isLiveProgressProp ?? items.some((item) => !isToolGroupItemCompleted(item.view))
    const handleAccordionValueChange = React.useCallback(
      (value: string) => {
        const nextIsExpanded = value === 'tools'
        withScrollAnchor(() => setIsExpanded(nextIsExpanded), {
          enterReadingMode: nextIsExpanded,
          settleAfterMs: 220
        })
      },
      [setIsExpanded, withScrollAnchor]
    )

    const disclosure = (
      <div ref={anchorRef} className="group/child-tool-group w-full max-w-full" data-testid="child-tool-group">
        <Accordion
          type="single"
          collapsible
          value={isExpanded ? 'tools' : ''}
          onValueChange={handleAccordionValueChange}>
          <AccordionItem value="tools" className="border-0 first:border-t-0">
            <AccordionTrigger className="group/tool-group-trigger h-auto min-h-7 w-fit max-w-full flex-none justify-start gap-1.5 rounded bg-transparent px-0 py-0.5 text-left font-normal shadow-none select-none hover:no-underline focus-visible:bg-accent/50 [&>svg]:size-3.5 [&>svg]:-rotate-90 [&>svg]:opacity-0 [&>svg]:transition-[transform,opacity] hover:[&>svg]:opacity-60 focus-visible:[&>svg]:opacity-60 [&[data-state=open]>svg]:rotate-0 [&[data-state=open]>svg]:opacity-60">
              <div className="min-w-0 overflow-hidden">
                <ToolBlockGroupHeaderContent
                  items={items}
                  count={header?.count}
                  digest={header?.digest}
                  activityLabel={isThinking ? t('message.tools.thinkingHeader') : undefined}
                  activityIcon={isThinking ? TOOL_GROUP_THINKING_ICON : undefined}
                  isLiveProgress={isLiveProgress}
                  summary={title}
                  preferSummary={title !== undefined}
                  semanticToolTitle
                  showContentIcon
                  showLatestWhenComplete
                />
              </div>
            </AccordionTrigger>
            <AccordionContent
              data-testid="child-tool-group-content"
              className="px-0 pt-2 pb-0 text-inherit"
              contentClassName="text-inherit motion-safe:data-[state=open]:[animation-duration:200ms] motion-safe:data-[state=closed]:[animation-duration:160ms] motion-reduce:animate-none">
              {children ?? (allItems && <ToolBlockGroupContent items={allItems} flattenSingleExploreFold />)}
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </div>
    )

    return <ToolGroupPartsBoundary allItemsCompleted={allItemsCompleted}>{disclosure}</ToolGroupPartsBoundary>
  }
)
ToolBlockGroup.displayName = 'ToolBlockGroup'
