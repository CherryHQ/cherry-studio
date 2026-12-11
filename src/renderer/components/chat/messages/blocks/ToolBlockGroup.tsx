import {
  Brain,
  CalendarDays,
  CircleCheck,
  CircleHelp,
  CircleStop,
  CircleX,
  Database,
  FileSearch,
  FileText,
  GitBranchPlus,
  Globe,
  ImageIcon,
  ListChecks,
  Loader2,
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
import { BeatLoader } from 'react-spinners'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@cherrystudio/ui'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { useProjectionPart, useProjectionPartValue } from '@renderer/hooks/agent/useProjectionPart'
import type { MessagePartRows } from '@renderer/utils/message/messagePartRows'
import { cn } from '@renderer/utils/style'
import { SESSION_CREATE_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { PROVIDER_WEB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'
import { getExternalToolDisplayTitle } from '@shared/ai/externalTool'
import type { CherryMessagePart } from '@shared/data/types/message'

import { useMessageDisclosureState } from '../hooks/useMessageDisclosureState'
import { useOptionalMessageRenderConfig } from '../MessageListProvider'
import MessageTools from '../tools/MessageTools'
import { AgentToolsType } from '../tools/shared/agentToolTypes'
import { getEffectiveStatus, type ToolStatus } from '../tools/shared/GenericTools'
import ToolHeader, { getReadableToolActivity } from '../tools/ToolHeader'
import {
  buildToolResponseFromPart,
  isToolPartAwaitingApproval,
  type ToolRenderItem,
  type ToolResponseLike
} from '../tools/toolResponse'
import BlockErrorFallback from './BlockErrorFallback'
import {
  PartsContext,
  PartsProvider,
  ToolPartScopeProvider,
  useMessagePartsScopeId,
  usePartsMap
} from './MessagePartsContext'
import { PlaceholderShimmerText } from './PlaceholderShimmerText'
import { SubagentStatusContext } from './SubagentStatusContext'
import { useMinimumDisplayDuration } from './useMinimumDisplayDuration'
import { useScrollAnchor } from './useScrollAnchor'

// ============ Types & Helpers ============

function isToolGroupItemCompleted(status: ToolResponseLike['status'] | undefined): boolean {
  return status === 'done' || status === 'error' || status === 'cancelled'
}

// Calculate actual waiting state for a tool item (not depending on hooks).
// AI-SDK-v6 ToolUIPart state (`approval-requested`) is the sole source of truth.
function getItemIsWaiting(item: ToolRenderItem, partsMap: MessagePartRows | null): boolean {
  if (item.toolResponse.status !== 'pending') return false
  if (item.part && 'state' in item.part) return item.part.state === 'approval-requested'
  return isToolPartAwaitingApproval(partsMap, item.toolResponse.toolCallId)
}

// Get effective UI status for an item
function getItemEffectiveStatus(item: ToolRenderItem, partsMap: MessagePartRows | null): ToolStatus {
  const isWaiting = getItemIsWaiting(item, partsMap)
  return getEffectiveStatus(item.toolResponse?.status, isWaiting)
}

// ============ Sub-Components ============

const LIVE_HEADER_MIN_DURATION_MS = 1200
const TOOL_GROUP_PROGRESS_COLOR = 'var(--foreground-tertiary)'

type ToolHeaderCandidate =
  | { key: string; kind: 'summary'; label: React.ReactNode }
  | { key: string; kind: 'activity'; label: React.ReactNode }
  | { key: string; kind: 'tool'; item: ToolRenderItem; status: ToolStatus }

function getToolHeaderCandidateKey(candidate: ToolHeaderCandidate): string {
  return candidate.key
}

const TOOL_GROUP_ICON_BY_NAME: Record<string, LucideIcon> = {
  [SESSION_CREATE_TOOL_NAME]: GitBranchPlus,
  [`mcp__cherry-tools__${SESSION_CREATE_TOOL_NAME}`]: GitBranchPlus,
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

type ToolGroupTool = ToolRenderItem['toolResponse']['tool']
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
  if (!tool || (tool.type !== 'mcp' && !tool.id.startsWith('mcp__') && !tool.name.startsWith('mcp__'))) {
    return undefined
  }

  const serverName = 'serverName' in tool && typeof tool.serverName === 'string' ? tool.serverName : ''
  const identityText = normalizeToolSemanticText(`${serverName} ${tool.id} ${tool.name}`)
  const targetText = normalizeToolSemanticText(`${serverName} ${tool.id} ${tool.name} ${tool.description ?? ''}`)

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

export function getToolGroupIcon(tool: ToolGroupTool | undefined, toolArguments?: unknown): LucideIcon {
  return (
    (tool && TOOL_GROUP_ICON_BY_NAME[tool.name]) || getMcpToolGroupPresentation(tool, toolArguments)?.icon || Wrench
  )
}

function ToolGroupContentIcon({ tool, toolArguments }: { tool?: ToolGroupTool; toolArguments?: unknown }) {
  const Icon = getToolGroupIcon(tool, toolArguments)
  return <Icon aria-hidden="true" className={TOOL_GROUP_ICON_CLASS_NAME} />
}

function getActivityCandidateKey(label: React.ReactNode): string {
  return typeof label === 'string' || typeof label === 'number' ? `activity:${label}` : 'activity'
}

function isErrorHeaderCandidate(candidate: ToolHeaderCandidate): boolean {
  return (
    candidate.kind === 'tool' &&
    (candidate.status === 'error' || candidate.item.toolResponse.response?.isError === true)
  )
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

interface ToolBlockGroupHeaderContentProps {
  items: ToolRenderItem[]
  count?: number
  activityLabel?: React.ReactNode
  activityIcon?: React.ReactNode
  elapsedText?: React.ReactNode
  summary?: React.ReactNode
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

/** What the model said the call is for; DeepSeek models are offered an `intent` argument because they call tools silently. */
function getToolIntent(args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const intent = (args as Record<string, unknown>).intent
  return typeof intent === 'string' && intent.trim() ? intent.trim() : undefined
}

export function hasToolIntent(item: ToolRenderItem): boolean {
  return getToolIntent(item.toolResponse.arguments) !== undefined
}

export function getToolGroupSemanticTitle(
  toolResponse: ToolResponseLike,
  status: ToolStatus,
  t: ReturnType<typeof useTranslation>['t']
) {
  return getToolTitle(toolResponse, status, t, true)
}

function getToolTitle(
  toolResponse: ToolResponseLike,
  status: ToolStatus,
  t: ReturnType<typeof useTranslation>['t'],
  withIntent: boolean
) {
  const toolName = toolResponse.tool.name
  const externalTitle = getExternalToolDisplayTitle(toolName, toolResponse.arguments)
  if (externalTitle) return externalTitle

  const isActive = status === 'invoking' || status === 'streaming' || status === 'waiting'
  const mcpPresentation = getMcpToolGroupPresentation(toolResponse.tool, toolResponse.arguments)
  if (mcpPresentation && status === 'error') return t('message.tools.activity.extensionFailed')
  const intent = withIntent ? getToolIntent(toolResponse.arguments) : undefined
  if (intent) return intent

  const activity =
    getReadableToolActivity(toolResponse.tool.name, toolResponse.arguments, isActive, t) ??
    (mcpPresentation ? getMcpToolGroupActivity(mcpPresentation, isActive, t) : undefined)
  if (!activity) return t(isActive ? 'message.processing' : 'message.tools.processed')
  if (!activity.description) return activity.label

  return activity.description.toLocaleLowerCase().includes(activity.label.toLocaleLowerCase())
    ? activity.description
    : `${activity.label} ${activity.description}`
}

export function getToolFoldTitle(item: ToolRenderItem, t: ReturnType<typeof useTranslation>['t']) {
  return getToolTitle(item.toolResponse, 'done', t, false)
}

function getSemanticToolTitle(
  candidate: Extract<ToolHeaderCandidate, { kind: 'tool' }>,
  t: ReturnType<typeof useTranslation>['t']
) {
  return getToolGroupSemanticTitle(candidate.item.toolResponse, candidate.status, t)
}

const DynamicToolBlockGroupHeaderContent = React.memo(
  ({
    items,
    count = items.length,
    activityLabel,
    activityIcon,
    elapsedText,
    summary,
    isLiveProgress,
    preferSummary,
    semanticToolTitle,
    showContentIcon,
    summaryIcon,
    showLatestWhenComplete
  }: ToolBlockGroupHeaderContentProps) => {
    const { t } = useTranslation()
    const partsMap = usePartsMap()
    const allCompleted = items.every((item) => isToolGroupItemCompleted(item.toolResponse.status))
    const fallbackLabel = summary ?? t('message.tools.groupHeader', { count })
    const nextCandidate = React.useMemo<ToolHeaderCandidate>(() => {
      if (preferSummary) {
        return { key: `summary:${String(fallbackLabel)}`, kind: 'summary', label: fallbackLabel }
      }

      if (activityLabel) {
        return { key: getActivityCandidateKey(activityLabel), kind: 'activity', label: activityLabel }
      }

      if (allCompleted && !showLatestWhenComplete) {
        return { key: `summary:${String(fallbackLabel)}`, kind: 'summary', label: fallbackLabel }
      }

      // Find items actually waiting for approval (using effective status)
      const waitingItems = items.filter((item) => getItemEffectiveStatus(item, partsMap) === 'waiting')

      // Prioritize showing waiting items that need approval
      const lastWaitingItem = waitingItems[waitingItems.length - 1]
      if (lastWaitingItem) {
        return { key: `${lastWaitingItem.id}:waiting`, kind: 'tool', item: lastWaitingItem, status: 'waiting' }
      }

      // Find running items (invoking or streaming)
      const runningItems = items.filter((item) => {
        const status = getItemEffectiveStatus(item, partsMap)
        return status === 'invoking' || status === 'streaming'
      })

      // Get the last running item (most recent) and render with animation
      const lastRunningItem = runningItems[runningItems.length - 1]
      if (lastRunningItem) {
        const lastRunningStatus = getItemEffectiveStatus(lastRunningItem, partsMap)
        return {
          key: `${lastRunningItem.id}:${lastRunningStatus}`,
          kind: 'tool',
          item: lastRunningItem,
          status: lastRunningStatus
        }
      }

      const latestItem = showLatestWhenComplete ? items.at(-1) : undefined
      if (latestItem) {
        const effectiveStatus = getItemEffectiveStatus(latestItem, partsMap)
        const latestStatus = latestItem.toolResponse.response?.isError === true ? 'error' : effectiveStatus
        return { key: `${latestItem.id}:${latestStatus}`, kind: 'tool', item: latestItem, status: latestStatus }
      }

      return { key: `summary:${String(fallbackLabel)}`, kind: 'summary', label: fallbackLabel }
    }, [activityLabel, allCompleted, fallbackLabel, items, partsMap, preferSummary, showLatestWhenComplete])
    const displayCandidate = useMinimumDisplayDuration(nextCandidate, {
      enabled: isLiveProgress,
      getKey: getToolHeaderCandidateKey,
      minimumDurationMs: LIVE_HEADER_MIN_DURATION_MS,
      shouldBypass: shouldBypassHeaderStabilization
    })
    const renderWithElapsed = (content: React.ReactNode, icon?: React.ReactNode) => (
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
    const renderSemanticTitle = (title: React.ReactNode, icon?: React.ReactNode, key?: React.Key) =>
      renderWithElapsed(
        <div className="flex max-w-full min-w-0 items-center gap-1.5 overflow-hidden text-[13px]" key={key}>
          <span className="block truncate font-normal text-foreground-tertiary transition-colors duration-150 group-hover/tool-group-trigger:text-foreground">
            {title}
          </span>
          {isLiveProgress && (
            <span aria-hidden="true" className="flex shrink-0 items-center">
              <BeatLoader color={TOOL_GROUP_PROGRESS_COLOR} size={4} speedMultiplier={0.8} />
            </span>
          )}
        </div>,
        icon
      )

    const latestTool = items.at(-1)?.toolResponse
    const latestToolIcon = showContentIcon ? (
      <ToolGroupContentIcon tool={latestTool?.tool} toolArguments={latestTool?.arguments} />
    ) : undefined

    if (displayCandidate.kind === 'summary') {
      return renderWithElapsed(
        <div className="flex items-center text-[13px]">
          <span className="font-normal whitespace-nowrap text-foreground-tertiary transition-colors duration-150 group-hover/tool-group-trigger:text-foreground">
            {displayCandidate.label}
          </span>
        </div>,
        summaryIcon ?? latestToolIcon
      )
    }

    if (displayCandidate.kind === 'activity') {
      if (semanticToolTitle) return renderSemanticTitle(displayCandidate.label, activityIcon ?? latestToolIcon)

      return renderWithElapsed(
        <div className="flex min-w-0 items-center text-[13px]">
          <PlaceholderShimmerText className="truncate font-normal text-foreground-tertiary transition-colors duration-150 group-hover/tool-group-trigger:text-foreground">
            {displayCandidate.label}
          </PlaceholderShimmerText>
        </div>
      )
    }

    if (semanticToolTitle) {
      const title = getSemanticToolTitle(displayCandidate, t)
      const icon = showContentIcon ? (
        <ToolGroupContentIcon
          tool={displayCandidate.item.toolResponse.tool}
          toolArguments={displayCandidate.item.toolResponse.arguments}
        />
      ) : undefined
      return renderSemanticTitle(title, icon, displayCandidate.item.id)
    }

    return renderWithElapsed(
      <div className="max-w-full min-w-0 overflow-hidden" key={displayCandidate.item.id}>
        <ToolHeader
          toolResponse={displayCandidate.item.toolResponse}
          variant="collapse-label"
          status={displayCandidate.status}
          shimmer={isLiveProgress}
        />
      </div>
    )
  }
)
DynamicToolBlockGroupHeaderContent.displayName = 'DynamicToolBlockGroupHeaderContent'

export const ToolBlockGroupHeaderContent = React.memo((props: ToolBlockGroupHeaderContentProps) => {
  const { t } = useTranslation()
  const {
    activityLabel,
    elapsedText,
    items,
    count = items.length,
    preferSummary,
    showContentIcon,
    showLatestWhenComplete,
    summary,
    summaryIcon
  } = props
  const allCompleted = items.every((item) => isToolGroupItemCompleted(item.toolResponse.status))
  const fallbackLabel = summary ?? t('message.tools.groupHeader', { count })

  if (preferSummary || (allCompleted && !showLatestWhenComplete && !activityLabel)) {
    return (
      <div className="flex max-w-full min-w-0 items-center gap-1.5 overflow-hidden text-[13px]">
        {(summaryIcon || showContentIcon) && (
          <span
            aria-hidden="true"
            className="flex size-3.5 shrink-0 items-center justify-center text-foreground-tertiary transition-colors duration-150 group-hover/tool-group-trigger:text-foreground"
            data-testid="tool-group-content-icon">
            {summaryIcon ?? (
              <ToolGroupContentIcon
                tool={items.at(-1)?.toolResponse.tool}
                toolArguments={items.at(-1)?.toolResponse.arguments}
              />
            )}
          </span>
        )}
        <div className="min-w-0 overflow-hidden">
          <div className="flex min-w-0 items-center text-[13px]">
            <span className="truncate font-normal text-foreground-tertiary transition-colors duration-150 group-hover/tool-group-trigger:text-foreground">
              {fallbackLabel}
            </span>
          </div>
        </div>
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

  return <DynamicToolBlockGroupHeaderContent {...props} />
})
ToolBlockGroupHeaderContent.displayName = 'ToolBlockGroupHeaderContent'

// Component for tool list content with auto-scroll
interface ToolBlockGroupContentProps {
  items: ToolRenderItem[]
  scrollRef?: React.RefObject<HTMLDivElement | null>
}

export const ToolBlockGroupRow = ({ item }: { item: ToolRenderItem }) => {
  const { flatToolSteps } = useOptionalMessageRenderConfig()
  // Flat mode shows the model's intent inline on the single row instead of a separate paragraph above it.
  const intent = flatToolSteps ? undefined : getToolIntent(item.toolResponse.arguments)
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
}

/** Splits a run into folds: adjacent calls with intents that do the same kind of thing share one. */
function foldSameKindCalls(items: ToolRenderItem[], kindOf: (item: ToolRenderItem) => string): ToolRenderItem[][] {
  const folds: ToolRenderItem[][] = []
  for (const item of items) {
    const fold = folds.at(-1)
    if (fold && hasToolIntent(fold[0]) && hasToolIntent(item) && kindOf(fold[0]) === kindOf(item)) fold.push(item)
    else folds.push([item])
  }
  return folds
}

export const ToolBlockGroupContent = React.memo(({ items, scrollRef }: ToolBlockGroupContentProps) => {
  const { t } = useTranslation()
  const { flatToolSteps } = useOptionalMessageRenderConfig()
  const kindOf = (item: ToolRenderItem) => getToolFoldTitle(item, t)
  const folds = flatToolSteps ? items.map((item) => [item]) : foldSameKindCalls(items, kindOf)
  return (
    <div
      ref={scrollRef}
      className={cn('tool-block-group-content flex w-full flex-col', flatToolSteps ? 'gap-0' : 'gap-2')}>
      {folds.map((fold) =>
        fold.length === 1 ? (
          <ToolBlockGroupRow key={fold[0].id} item={fold[0]} />
        ) : (
          <ToolBlockGroup key={fold[0].id} items={fold} title={kindOf(fold[0])}>
            <div className="flex w-full flex-col gap-2">
              {fold.map((item) => (
                <ToolBlockGroupRow key={item.id} item={item} />
              ))}
            </div>
          </ToolBlockGroup>
        )
      )}
    </div>
  )
})
ToolBlockGroupContent.displayName = 'ToolBlockGroupContent'

const TOOL_STEP_STATUS_ICON: Record<ToolStatus, { icon: LucideIcon; className: string }> = {
  pending: { icon: Loader2, className: 'text-foreground-tertiary motion-safe:animate-spin' },
  invoking: { icon: Loader2, className: 'text-foreground-tertiary motion-safe:animate-spin' },
  streaming: { icon: Loader2, className: 'text-foreground-tertiary motion-safe:animate-spin' },
  waiting: { icon: CircleHelp, className: 'text-warning' },
  done: { icon: CircleCheck, className: 'text-success/80' },
  error: { icon: CircleX, className: 'text-error' },
  cancelled: { icon: CircleStop, className: 'text-foreground-tertiary' }
}

/** Leading status mark of a flat tool step row. */
export function ToolStepStatusIcon({ status, hasError }: { status: ToolStatus; hasError?: boolean }) {
  const { icon: Icon, className } = TOOL_STEP_STATUS_ICON[hasError ? 'error' : status]
  return (
    <span aria-hidden="true" data-testid="tool-step-status" className="flex h-[22px] shrink-0 items-center">
      <Icon className={cn('size-3', className)} />
    </span>
  )
}

const ScopedToolItem = React.memo(function ScopedToolItem({ item }: { item: ToolRenderItem }) {
  const messageId = useMessagePartsScopeId()
  const partsMap = usePartsMap()
  const { flatToolSteps } = useOptionalMessageRenderConfig()
  const readSubagentStatus = React.use(SubagentStatusContext)
  const part = useProjectionPart(item.id, item.part)
  const response = part && part !== item.part ? buildToolResponseFromPart(part, item.id) : item.toolResponse
  const toolResponse = response ?? item.toolResponse
  const rawStatus = getItemEffectiveStatus({ ...item, part: part ?? item.part, toolResponse }, partsMap)
  const toolName = toolResponse.tool.name
  const isSubagentTool = toolName === AgentToolsType.Agent || toolName === AgentToolsType.Task
  const effectiveStatus = isSubagentTool
    ? (readSubagentStatus(toolResponse.toolCallId, rawStatus) ?? rawStatus)
    : rawStatus
  const tool = <MessageTools toolResponse={toolResponse} />
  return (
    <ToolPartScopeProvider messageId={messageId} part={part}>
      {flatToolSteps ? (
        <div data-flat-step className="flex w-full min-w-0 items-start gap-2.5">
          <ToolStepStatusIcon
            status={effectiveStatus}
            hasError={effectiveStatus === 'error' || toolResponse.response?.isError === true}
          />
          <div className="min-w-0 flex-1">{tool}</div>
        </div>
      ) : (
        tool
      )}
    </ToolPartScopeProvider>
  )
})

const isStreamingThought = (part: CherryMessagePart | undefined) =>
  part?.type === 'reasoning' && part.state === 'streaming'

export interface ToolGroupSummary {
  candidates: ToolRenderItem[]
  count: number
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
      items[0] ? `${title ? 'tool-fold' : 'tool-group'}:${items[0].toolResponse.toolCallId ?? items[0].id}` : undefined,
      defaultExpanded
    )
    const { anchorRef, withScrollAnchor } = useScrollAnchor<HTMLDivElement>()
    const allItemsCompleted = items.every((item) => isToolGroupItemCompleted(item.toolResponse.status))
    const isLiveProgress =
      isLiveProgressProp ?? items.some((item) => !isToolGroupItemCompleted(item.toolResponse.status))

    const disclosure = (
      <div ref={anchorRef} className="group/child-tool-group w-full max-w-full" data-testid="child-tool-group">
        <Accordion
          type="single"
          collapsible
          value={isExpanded ? 'tools' : ''}
          onValueChange={(value) => {
            const nextIsExpanded = value === 'tools'
            withScrollAnchor(() => setIsExpanded(nextIsExpanded), {
              enterReadingMode: nextIsExpanded,
              settleAfterMs: 220
            })
          }}>
          <AccordionItem value="tools" className="border-0 first:border-t-0">
            <AccordionTrigger className="group/tool-group-trigger h-auto min-h-7 w-fit max-w-full flex-none justify-start gap-1.5 rounded bg-transparent px-0 py-0.5 text-left font-normal shadow-none select-none hover:no-underline focus-visible:bg-accent/50 focus-visible:outline-none [&>svg]:size-3.5 [&>svg]:-rotate-90 [&>svg]:opacity-0 [&>svg]:transition-[transform,opacity] hover:[&>svg]:opacity-60 focus-visible:[&>svg]:opacity-60 [&[data-state=open]>svg]:rotate-0 [&[data-state=open]>svg]:opacity-60">
              <div className="min-w-0 overflow-hidden">
                <ToolBlockGroupHeaderContent
                  items={items}
                  count={header?.count}
                  activityLabel={isThinking ? t('message.tools.thinkingHeader') : undefined}
                  activityIcon={
                    isThinking ? <Brain aria-hidden="true" className={TOOL_GROUP_ICON_CLASS_NAME} /> : undefined
                  }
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
              {children ?? (allItems && <ToolBlockGroupContent items={allItems} />)}
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </div>
    )

    return <ToolGroupPartsBoundary allItemsCompleted={allItemsCompleted}>{disclosure}</ToolGroupPartsBoundary>
  }
)
ToolBlockGroup.displayName = 'ToolBlockGroup'
