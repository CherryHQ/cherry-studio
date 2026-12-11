import {
  Bot,
  DoorOpen,
  FileEdit,
  FileSearch,
  FileText,
  FileType,
  FolderSearch,
  Globe,
  ListTodo,
  NotebookPen,
  Search,
  Send,
  ShieldCheck,
  Terminal,
  ToolCase,
  Workflow as WorkflowIcon,
  Wrench
} from 'lucide-react'
import type { ComponentPropsWithoutRef, FC, ReactNode } from 'react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'

import { Flex, Tooltip } from '@cherrystudio/ui'
import type { McpToolResponse, NormalToolResponse } from '@renderer/types/mcpTool'
import type { McpTool } from '@renderer/types/tool'
import { cn } from '@renderer/utils/style'
import { SESSION_CREATE_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { PROVIDER_WEB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'

import { PlaceholderShimmerText } from '../blocks/PlaceholderShimmerText'
import { useOptionalMessageListUi, useOptionalMessageRenderConfig } from '../MessageListProvider'
import { AgentToolsType, TO_MARKDOWN_RUNTIME_TOOL_NAME } from './shared/agentToolTypes'
import { GitBrandIcon, GitHubBrandIcon, NodeBrandIcon, NpmBrandIcon, PnpmBrandIcon } from './shared/CommandBrandIcons'
import { type ToolStatus, ToolStatusIndicator, useIsStreaming } from './shared/GenericTools'

type Translate = (key: string, options?: Record<string, string>) => string
const SESSION_CREATE_RUNTIME_TOOL_NAME = `mcp__cherry-tools__${SESSION_CREATE_TOOL_NAME}`
export interface ToolActivity {
  label: string
  description?: string
}

export interface ToolHeaderProps {
  toolResponse?: McpToolResponse | NormalToolResponse

  label?: string
  toolName?: string
  args?: unknown
  icon?: ReactNode
  params?: ReactNode
  stats?: ReactNode

  // Common config
  status?: ToolStatus
  hasError?: boolean
  showStatus?: boolean // default true
  shimmer?: boolean

  // Style variant
  variant?: 'standalone' | 'collapse-label'
}

/** Model-supplied intent for a flat timeline row; shell commands also fall back to `description`. */
export function getFlatToolIntent(args: unknown, includeDescription: boolean): string | undefined {
  return getStringArg(args, 'intent') ?? (includeDescription ? getStringArg(args, 'description') : undefined)
}

const TOOL_HEADER_UI: Record<string, { icon: ReactNode; labelKey?: string }> = {
  [AgentToolsType.Agent]: { icon: <Bot size={14} /> },
  [AgentToolsType.Read]: { icon: <FileText size={14} />, labelKey: 'message.tools.labels.readFile' },
  [AgentToolsType.Task]: { icon: <ListTodo size={14} />, labelKey: 'message.tools.labels.task' },
  [AgentToolsType.TaskCreate]: { icon: <ListTodo size={14} />, labelKey: 'message.tools.labels.taskCreate' },
  [AgentToolsType.TaskGet]: { icon: <ListTodo size={14} />, labelKey: 'message.tools.labels.taskGet' },
  [AgentToolsType.TaskUpdate]: { icon: <ListTodo size={14} />, labelKey: 'message.tools.labels.taskUpdate' },
  [AgentToolsType.TaskList]: { icon: <ListTodo size={14} />, labelKey: 'message.tools.labels.taskList' },
  [AgentToolsType.TaskOutput]: { icon: <ListTodo size={14} />, labelKey: 'message.tools.labels.taskOutput' },
  [AgentToolsType.TaskStop]: { icon: <ListTodo size={14} />, labelKey: 'message.tools.labels.taskStop' },
  [AgentToolsType.Bash]: { icon: <Terminal size={14} />, labelKey: 'message.tools.labels.bash' },
  [AgentToolsType.BashOutput]: { icon: <Terminal size={14} />, labelKey: 'message.tools.labels.bashOutput' },
  [AgentToolsType.Search]: { icon: <Search size={14} />, labelKey: 'message.tools.labels.search' },
  [AgentToolsType.Glob]: { icon: <FolderSearch size={14} />, labelKey: 'message.tools.labels.glob' },
  [AgentToolsType.Grep]: { icon: <FileSearch size={14} />, labelKey: 'message.tools.labels.grep' },
  [AgentToolsType.Write]: { icon: <FileText size={14} />, labelKey: 'message.tools.labels.write' },
  [AgentToolsType.Edit]: { icon: <FileEdit size={14} />, labelKey: 'message.tools.labels.edit' },
  [AgentToolsType.MultiEdit]: { icon: <FileText size={14} />, labelKey: 'message.tools.labels.multiEdit' },
  [AgentToolsType.WebSearch]: { icon: <Globe size={14} />, labelKey: 'message.tools.labels.webSearch' },
  [PROVIDER_WEB_SEARCH_TOOL_NAME]: { icon: <Globe size={14} />, labelKey: 'message.tools.labels.webSearch' },
  [AgentToolsType.WebFetch]: { icon: <Globe size={14} />, labelKey: 'message.tools.labels.webFetch' },
  [AgentToolsType.NotebookEdit]: { icon: <NotebookPen size={14} />, labelKey: 'message.tools.labels.notebookEdit' },
  [AgentToolsType.TodoWrite]: { icon: <ListTodo size={14} />, labelKey: 'message.tools.labels.todoWrite' },
  [AgentToolsType.ExitPlanMode]: { icon: <DoorOpen size={14} />, labelKey: 'message.tools.labels.exitPlanMode' },
  [AgentToolsType.SendMessage]: { icon: <Send size={14} /> },
  [AgentToolsType.TeamCreate]: { icon: <Bot size={14} /> },
  [AgentToolsType.TeamDelete]: { icon: <Bot size={14} /> },
  [AgentToolsType.EnterWorktree]: { icon: <DoorOpen size={14} /> },
  [AgentToolsType.ExitWorktree]: { icon: <DoorOpen size={14} /> },
  [AgentToolsType.Workflow]: { icon: <WorkflowIcon size={14} />, labelKey: 'message.tools.labels.workflow' },
  [AgentToolsType.Skill]: { icon: <ToolCase size={14} />, labelKey: 'message.tools.labels.skill' },
  [TO_MARKDOWN_RUNTIME_TOOL_NAME]: { icon: <FileType size={14} />, labelKey: 'message.tools.labels.toMarkdown' }
}

const getAgentToolIcon = (toolName: string): ReactNode => TOOL_HEADER_UI[toolName]?.icon ?? <Wrench size={14} />

const getAgentToolLabel = (toolName: string, t: Translate): string => {
  const labelKey = TOOL_HEADER_UI[toolName]?.labelKey
  return labelKey ? t(labelKey) : toolName
}

function getStringArg(args: unknown, key: string): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const value = (args as Record<string, unknown>)[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function getStringInput(args: unknown): string | undefined {
  return typeof args === 'string' && args.trim() ? args.trim() : undefined
}

function getTaskIdTarget(args: unknown, t: Translate): string | undefined {
  const taskId = getStringArg(args, 'taskId') ?? getStringArg(args, 'task_id') ?? getStringArg(args, 'shell_id')
  return taskId ? t('message.tools.activity.taskId', { id: taskId }) : undefined
}

function getReadableUrlTarget(t: Translate): string {
  return t('message.tools.activity.webPage')
}

function getReadableFileGroup(text: string | undefined, t: Translate): string | undefined {
  if (!text) return undefined
  const value = text.toLowerCase()
  if (
    value.includes('readme') ||
    value.includes('package.json') ||
    value.includes('go.mod') ||
    value.includes('cargo.toml') ||
    value.includes('tsconfig') ||
    value.includes('.config.')
  ) {
    return t('message.tools.activity.configFiles')
  }
  if (value.includes('*.md') || value.includes('.md') || value.includes('markdown') || value.includes('md files')) {
    return t('message.tools.activity.documentFiles')
  }
  if (/\.(png|jpe?g|gif|webp|svg|ico)\b/.test(value)) {
    return t('message.tools.activity.imageFiles')
  }
  if (value.includes('locales') || value.includes('i18n')) {
    return t('message.tools.activity.translationFiles')
  }
  if (/\.(ts|tsx|js|jsx|json|css|go|rs|py|java|kt|swift|cpp|c|h)\b/.test(value)) {
    return t('message.tools.activity.codeFiles')
  }
  return undefined
}

function getReadablePathTarget(filePath: string | undefined, t: Translate): string | undefined {
  return getReadableFileGroup(filePath, t) ?? (filePath ? t('message.tools.activity.file') : undefined)
}

const SEARCH_PATTERN_META_RE = /[\\^$.*+?()[\]{}|]/
const COMMAND_PREVIEW_MAX_LENGTH = 160

function normalizeCommandPreview(command: string): string {
  return command.replace(/\s+/g, ' ').trim()
}

function truncateCommandPreview(command: string): string {
  const normalized = normalizeCommandPreview(command)
  if (normalized.length <= COMMAND_PREVIEW_MAX_LENGTH) return normalized

  const maxContentLength = COMMAND_PREVIEW_MAX_LENGTH - 1
  const prefix = normalized.slice(0, maxContentLength)
  const separatorIndex = Math.max(
    prefix.lastIndexOf(' && '),
    prefix.lastIndexOf(' || '),
    prefix.lastIndexOf(' ; '),
    prefix.lastIndexOf(' | ')
  )
  if (separatorIndex > 0) return `${prefix.slice(0, separatorIndex).trimEnd()}…`

  const whitespaceIndex = prefix.lastIndexOf(' ')
  if (whitespaceIndex > 0) return `${prefix.slice(0, whitespaceIndex).trimEnd()}…`

  return `${prefix}…`
}

function getCommandPreview(toolName: string, args: unknown): { text: string; fullText: string } | undefined {
  if (toolName !== AgentToolsType.Bash && toolName !== AgentToolsType.BashOutput) return undefined

  const command = getStringArg(args, 'command')
  if (!command) return undefined

  return {
    text: truncateCommandPreview(command),
    fullText: normalizeCommandPreview(command)
  }
}

function getReadableSearchTarget(value: string | undefined, t: Translate): string {
  const text = value?.trim()
  if (!text) return t('message.tools.activity.relatedContent')
  const fileGroup = getReadableFileGroup(text, t)
  if (fileGroup) return fileGroup
  if (SEARCH_PATTERN_META_RE.test(text) || text.length > 48) return t('message.tools.activity.relatedContent')
  return text
}

function getShellWords(command: string | undefined): string[] {
  return (
    command
      ?.match(/"[^"]+"|'[^']+'|\S+/g)
      ?.map((word) => word.replace(/^['"]|['"]$/g, ''))
      .filter((word) => word && !word.startsWith('-') && word !== '&&' && word !== '||') ?? []
  )
}

function getCommandPathTarget(command: string | undefined, t: Translate): string {
  const words = getShellWords(command)
  const firstPath = words.slice(1).find((word) => /[/.]/.test(word) && !/^https?:\/\//i.test(word))
  return getReadablePathTarget(firstPath, t) ?? t('message.tools.activity.file')
}

function getDownloadedTarget(command: string | undefined, t: Translate): string {
  const url = command?.match(/https?:\/\/[^\s'")]+/i)?.[0]
  if (!url) return t('message.tools.activity.file')
  try {
    const parsed = new URL(url)
    const fileName = parsed.pathname.split('/').filter(Boolean).pop()
    if (/\.(?:zip|tar|tgz|gz|bz2|xz|7z|rar)$/i.test(fileName ?? '')) {
      return t('message.tools.activity.archive')
    }
    return getReadableFileGroup(fileName, t) ?? t('message.tools.activity.file')
  } catch {
    return t('message.tools.activity.file')
  }
}

function getActivityLabels(active: boolean, t: Translate) {
  return active
    ? {
        build: t('message.tools.activity.building'),
        check: t('message.tools.activity.checking'),
        copy: t('message.tools.activity.copying'),
        create: t('message.tools.activity.creating'),
        delete: t('message.tools.activity.deleting'),
        download: t('message.tools.activity.downloading'),
        execute: t('message.tools.activity.executingCommand'),
        extract: t('message.tools.activity.extracting'),
        handle: t('message.tools.activity.handling'),
        install: t('message.tools.activity.installing'),
        modify: t('message.tools.activity.modifying'),
        move: t('message.tools.activity.moving'),
        open: t('message.tools.activity.opening'),
        search: t('message.tools.activity.searching'),
        start: t('message.tools.activity.starting'),
        switch: t('message.tools.activity.switching'),
        sync: t('message.tools.activity.syncing'),
        upload: t('message.tools.activity.uploading'),
        view: t('message.tools.activity.viewing'),
        write: t('message.tools.activity.writing')
      }
    : {
        build: t('message.tools.activity.build'),
        check: t('message.tools.activity.check'),
        copy: t('message.tools.activity.copy'),
        create: t('message.tools.activity.create'),
        delete: t('message.tools.activity.delete'),
        download: t('message.tools.activity.download'),
        execute: t('message.tools.activity.executeCommand'),
        extract: t('message.tools.activity.extract'),
        handle: t('message.tools.activity.handle'),
        install: t('message.tools.activity.install'),
        modify: t('message.tools.activity.modify'),
        move: t('message.tools.activity.move'),
        open: t('message.tools.activity.open'),
        search: t('message.tools.activity.search'),
        start: t('message.tools.activity.start'),
        switch: t('message.tools.activity.switch'),
        sync: t('message.tools.activity.sync'),
        upload: t('message.tools.activity.upload'),
        view: t('message.tools.activity.view'),
        write: t('message.tools.activity.write')
      }
}

function getCommandActivity(args: unknown, active: boolean, t: Translate): ToolActivity {
  const description = getStringArg(args, 'description')
  const command = getStringArg(args, 'command')
  const text = `${description ?? ''} ${command ?? ''}`.toLowerCase()
  const labels = getActivityLabels(active, t)

  if (/\b(?:npm|pnpm|yarn|bun|pip3?|poetry|uv|cargo|go|brew)\s+(?:install|add|get)\b/.test(text)) {
    return { label: labels.install, description: t('message.tools.activity.projectDependencies') }
  }
  if (/\b(?:npm|pnpm|yarn|bun|pip3?|poetry|uv|cargo|brew)\s+(?:remove|uninstall|rm)\b/.test(text)) {
    return { label: labels.delete, description: t('message.tools.activity.projectDependencies') }
  }
  if (/\b(?:npm|pnpm|yarn|bun|pip3?|poetry|uv|cargo|go|brew)\s+(?:list|ls|outdated|update|upgrade)\b/.test(text)) {
    return { label: labels.view, description: t('message.tools.activity.projectDependencies') }
  }
  if (/\b(?:curl|wget)\b/.test(text)) {
    return { label: labels.download, description: getDownloadedTarget(command, t) }
  }
  if (/\bgit\s+clone\b/.test(text))
    return { label: labels.download, description: t('message.tools.activity.repository') }
  if (/\bgit\s+(?:pull|fetch|rebase|merge)\b/.test(text)) {
    return { label: labels.sync, description: t('message.tools.activity.repository') }
  }
  if (/\bgit\s+(?:checkout|switch|branch)\b/.test(text)) {
    return { label: labels.switch, description: t('message.tools.activity.branch') }
  }
  if (/\bgit\s+(?:status|diff|log|show|blame)\b/.test(text)) {
    return { label: labels.view, description: t('message.tools.activity.projectChanges') }
  }
  if (/\bgit\s+commit\b/.test(text))
    return { label: labels.write, description: t('message.tools.activity.projectChanges') }
  if (/\bgit\s+push\b/.test(text))
    return { label: labels.upload, description: t('message.tools.activity.projectChanges') }
  if (/\bgh\s+(?:api|auth|pr|issue|run|workflow|repo)\b/.test(text)) {
    return { label: labels.view, description: t('message.tools.activity.codeHostInfo') }
  }
  if (/\bgit\s+(?:remote|rev-parse|tag|ls-files|submodule)\b/.test(text)) {
    return { label: labels.view, description: t('message.tools.activity.repository') }
  }
  if (/\b(?:cp|rsync)\b/.test(text)) return { label: labels.copy, description: getCommandPathTarget(command, t) }
  if (/\bmv\b/.test(text)) return { label: labels.move, description: getCommandPathTarget(command, t) }
  if (/\b(?:rm|rmdir)\b/.test(text)) return { label: labels.delete, description: getCommandPathTarget(command, t) }
  if (/\bmkdir\b/.test(text)) return { label: labels.create, description: t('message.tools.activity.folder') }
  if (/\btouch\b/.test(text)) return { label: labels.create, description: getCommandPathTarget(command, t) }
  if (/\b(?:unzip|tar)\b/.test(text)) return { label: labels.extract, description: t('message.tools.activity.archive') }
  if (
    /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve)\b|\b(?:cargo|go)\s+run\b|\b(?:vite|next|nuxt|electron-vite)\s+(?:dev|serve)\b|\bdocker\s+compose\s+up\b/.test(
      text
    )
  ) {
    return { label: labels.start, description: t('message.tools.activity.projectTask') }
  }
  if (/\b(?:open|xdg-open)\b/.test(text) || /^\s*start\b/i.test(command ?? '')) {
    return { label: labels.open, description: getCommandPathTarget(command, t) }
  }
  if (
    /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|compile|package)\b|\b(?:vite|next|nuxt|electron-vite)\s+build\b|\b(?:tsup|rollup|webpack|electron-builder)\b/.test(
      text
    )
  ) {
    return { label: labels.build, description: t('message.tools.activity.projectFiles') }
  }
  if (
    /(\btest\b|\blint\b|\btypecheck\b|\bcheck\b|\bvitest\b|\bjest\b|\bplaywright\b|\btsc\b|\beslint\b|\bbiome\b)/.test(
      text
    )
  ) {
    return { label: labels.check, description: t('message.tools.activity.projectChecks') }
  }
  if (/(\brg\b|\bgrep\b|\bag\b|\bfd\b|\bfind\b|\blocate\b)/.test(text)) {
    return {
      label: labels.search,
      description: description ? getReadableSearchTarget(description, t) : t('message.tools.activity.relatedContent')
    }
  }
  if (/\bpwd\b/.test(text)) return { label: labels.view, description: t('message.tools.activity.currentFolder') }
  if (/\bcd\b/.test(text)) return { label: labels.switch, description: t('message.tools.activity.folder') }
  if (/\b(?:env|printenv|uname|sw_vers|which|where)\b|\bcommand\s+-v\b|\b[\w.-]+\s+(?:--version|-v)\b/.test(text)) {
    return { label: labels.view, description: t('message.tools.activity.environmentInfo') }
  }
  if (/(\bcat\b|\bhead\b|\btail\b|\bless\b|\bmore\b|\bsed\s+-n\b|\bawk\b|\bwc\b|\bstat\b|\bdu\b)/.test(text)) {
    return { label: labels.view, description: getCommandPathTarget(command, t) }
  }
  const fileGroup = getReadableFileGroup(text, t)
  if (fileGroup) return { label: labels.search, description: fileGroup }
  if (text.includes('root directory'))
    return { label: labels.view, description: t('message.tools.activity.projectRootFiles') }
  if (text.includes('project directory'))
    return { label: labels.view, description: t('message.tools.activity.projectFiles') }
  if (/(\bls\b|\btree\b|\blist\b)/.test(text))
    return { label: labels.view, description: t('message.tools.activity.fileList') }

  return {
    label: labels.execute,
    description: t('message.tools.activity.projectTask')
  }
}

export function getReadableToolActivity(
  toolName: string,
  args: unknown,
  active: boolean,
  t: Translate
): ToolActivity | undefined {
  if (toolName === 'automation_repl' || toolName === 'mcp__automation__js') {
    return { label: getStringArg(args, 'title') ?? t('message.tools.automation.execute') }
  }
  if (toolName === 'automation_repl_reset' || toolName === 'mcp__automation__reset') {
    return { label: t('message.tools.automation.reset') }
  }
  const labels = getActivityLabels(active, t)
  const searchText = getStringInput(args) ?? getStringArg(args, 'pattern') ?? getStringArg(args, 'query')

  switch (toolName) {
    case AgentToolsType.Agent:
    case AgentToolsType.Task:
      return {
        label: labels.handle,
        description:
          getStringArg(args, 'description') ?? getStringArg(args, 'prompt') ?? t('message.tools.activity.assistantTask')
      }
    case AgentToolsType.Workflow:
      return {
        label: active ? t('message.tools.workflow.orchestrating') : t('message.tools.workflow.started'),
        description: getStringArg(args, 'name') ?? t('message.tools.workflow.workflow')
      }
    case SESSION_CREATE_TOOL_NAME:
    case SESSION_CREATE_RUNTIME_TOOL_NAME:
      return {
        label: t(active ? 'message.tools.sessionCreate.creating' : 'message.tools.sessionCreate.created'),
        description: getStringArg(args, 'title') ?? t('message.tools.sessionCreate.untitled')
      }
    case AgentToolsType.TaskCreate:
      return {
        label: t('message.tools.labels.taskCreate'),
        description:
          getStringArg(args, 'subject') ?? getStringArg(args, 'description') ?? t('message.tools.activity.taskList')
      }
    case AgentToolsType.TaskGet:
      return {
        label: t('message.tools.labels.taskGet'),
        description: getTaskIdTarget(args, t) ?? t('message.tools.activity.taskList')
      }
    case AgentToolsType.TaskList:
      return { label: t('message.tools.labels.taskList'), description: t('message.tools.activity.taskList') }
    case AgentToolsType.TaskOutput:
      return {
        label: t('message.tools.labels.taskOutput'),
        description: getTaskIdTarget(args, t) ?? t('message.tools.activity.taskList')
      }
    case AgentToolsType.TaskUpdate:
      return {
        label: t('message.tools.labels.taskUpdate'),
        description:
          getStringArg(args, 'subject') ??
          getStringArg(args, 'description') ??
          getTaskIdTarget(args, t) ??
          t('message.tools.activity.taskList')
      }
    case AgentToolsType.TaskStop:
      return {
        label: t('message.tools.labels.taskStop'),
        description: getTaskIdTarget(args, t) ?? t('message.tools.activity.taskList')
      }
    case AgentToolsType.Bash:
    case AgentToolsType.BashOutput:
      return getCommandActivity(args, active, t)
    case AgentToolsType.Glob:
      return {
        label: labels.search,
        description: getReadableFileGroup(getStringArg(args, 'pattern'), t) ?? t('message.tools.activity.matchingFiles')
      }
    case AgentToolsType.Grep:
    case AgentToolsType.Search:
      return { label: labels.search, description: getReadableSearchTarget(searchText, t) }
    case AgentToolsType.Read:
      return { label: labels.view, description: getReadablePathTarget(getStringArg(args, 'file_path'), t) }
    case AgentToolsType.Write:
      return { label: labels.write, description: getReadablePathTarget(getStringArg(args, 'file_path'), t) }
    case AgentToolsType.Edit:
    case AgentToolsType.MultiEdit:
    case AgentToolsType.NotebookEdit:
      return {
        label: labels.modify,
        description: getReadablePathTarget(getStringArg(args, 'file_path') ?? getStringArg(args, 'notebook_path'), t)
      }
    case AgentToolsType.WebSearch:
    case PROVIDER_WEB_SEARCH_TOOL_NAME:
      return { label: labels.search, description: getReadableSearchTarget(getStringArg(args, 'query'), t) }
    case AgentToolsType.WebFetch:
      return {
        label: labels.view,
        description: getReadableUrlTarget(t)
      }
    case AgentToolsType.TodoWrite:
      return { label: labels.modify, description: t('message.tools.activity.taskList') }
    case AgentToolsType.Skill:
      return { label: labels.handle, description: t('message.tools.activity.assistantTask') }
    case AgentToolsType.ToolSearch:
      return { label: labels.search, description: t('message.tools.activity.availableFeatures') }
    case AgentToolsType.ListMcpResources:
    case AgentToolsType.ReadMcpResource:
      return { label: labels.view, description: t('message.tools.activity.availableResources') }
    case AgentToolsType.EnterWorktree:
    case AgentToolsType.ExitWorktree:
      return { label: labels.switch, description: t('message.tools.activity.workspace') }
    case AgentToolsType.ExitPlanMode:
      return { label: labels.write, description: t('message.tools.activity.plan') }
    default:
      return undefined
  }
}

export function getReadableToolDescription(toolName: string, args: unknown, t: Translate): string | undefined {
  return getReadableToolActivity(toolName, args, false, t)?.description
}

function isActiveStatus(status: ToolStatus | undefined): boolean {
  return status === 'pending' || status === 'invoking' || status === 'streaming' || status === 'waiting'
}

const getToolDescription = (toolName: string, args: unknown, t: Translate): string | undefined => {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined

  const readableDescription = getReadableToolDescription(toolName, args, t)
  if (readableDescription) return readableDescription

  // Common description fields
  const argsRecord = args as Record<string, unknown>
  return (
    argsRecord.description ||
    argsRecord.file_path ||
    argsRecord.pattern ||
    argsRecord.query ||
    argsRecord.command ||
    argsRecord.url
  )?.toString()
}

const HeaderContainer = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div
    className={[
      'flex min-w-0 items-center gap-2 rounded-xl border border-border bg-background px-3 py-2 text-[13px]',
      className
    ]
      .filter(Boolean)
      .join(' ')}
    {...props}
  />
)

// Label variant: no border/padding, for use inside Collapse header
const LabelContainer = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div
    className={cn('flex min-w-0 max-w-full items-center gap-1 overflow-hidden text-[13px] leading-5', className)}
    {...props}
  />
)

const ToolName = ({ className, ...props }: ComponentPropsWithoutRef<typeof Flex>) => (
  <Flex className={cn('min-w-0 max-w-full shrink items-center overflow-hidden', className)} {...props} />
)

const DESCRIPTION_CLASS =
  'inline-block min-w-0 max-w-full shrink truncate font-normal text-[13px] text-muted-foreground'

const Description = ({ className, ...props }: ComponentPropsWithoutRef<'span'>) => (
  <span className={cn(DESCRIPTION_CLASS, className)} {...props} />
)

const STATS_CLASS = 'shrink-0 whitespace-nowrap font-normal text-[13px] text-muted-foreground'

const Stats = ({ className, ...props }: ComponentPropsWithoutRef<'span'>) => (
  <span className={[STATS_CLASS, className].filter(Boolean).join(' ')} {...props} />
)

const CommandPreview = ({ fullText, text, flat }: { fullText: string; text: string; flat?: boolean }) => {
  if (flat) {
    return (
      <span
        data-testid="tool-command-preview"
        title={fullText}
        className="min-w-0 flex-1 truncate text-[13px] text-foreground-tertiary">
        {text}
      </span>
    )
  }
  return (
    <code
      data-testid="tool-command-preview"
      title={fullText}
      className="hidden min-w-0 max-w-[clamp(6rem,42vw,32rem)] shrink-[2] truncate rounded bg-background-subtle px-1.5 py-0.5 font-['Menlo','Monaco','Courier_New',monospace] text-[12px] text-muted-foreground leading-4 sm:block">
      {text}
    </code>
  )
}

const StatusWrapper = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div className={['ml-auto flex shrink-0 items-center', className].filter(Boolean).join(' ')} {...props} />
)

const FLAT_DETAIL_CLASS = 'text-foreground-tertiary'

const FlatSeparator = () => (
  <span aria-hidden="true" className="shrink-0 text-foreground-tertiary">
    ·
  </span>
)

function useFlatLabel(variant: ToolHeaderProps['variant']): boolean {
  const { flatToolSteps } = useOptionalMessageRenderConfig()
  return variant === 'collapse-label' && flatToolSteps
}

const COMMAND_BRAND_ICONS: Array<[RegExp, FC<{ className?: string }>]> = [
  [/^git$/, GitBrandIcon],
  [/^gh$/, GitHubBrandIcon],
  [/^pnpm$/, PnpmBrandIcon],
  [/^(npm|npx)$/, NpmBrandIcon],
  [/^node$/, NodeBrandIcon]
]

const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_]\w*=/

function splitShellCommandSegments(command: string): string[][] {
  const segments: string[][] = [[]]
  let word = ''
  let hasWord = false
  let quote: "'" | '"' | null = null
  let escaped = false

  const flushWord = () => {
    if (!hasWord) return
    segments.at(-1)!.push(word)
    word = ''
    hasWord = false
  }

  const startSegment = () => {
    flushWord()
    if (segments.at(-1)!.length > 0) segments.push([])
  }

  for (let index = 0; index < command.length; index++) {
    const ch = command[index]
    if (escaped) {
      word += ch
      hasWord = true
      escaped = false
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      else {
        word += ch
        hasWord = true
      }
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && index + 1 < command.length) {
        escaped = true
        continue
      }
      if (ch === '"') quote = null
      else {
        word += ch
        hasWord = true
      }
      continue
    }
    if (ch === '\\') {
      escaped = true
      hasWord = true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasWord = true
      continue
    }
    if (/\s/.test(ch)) {
      if (ch === '\n') startSegment()
      else flushWord()
      continue
    }
    if (ch === ';' || ch === '|' || (ch === '&' && command[index + 1] === '&')) {
      startSegment()
      if ((ch === '|' || ch === '&') && command[index + 1] === ch) index++
      continue
    }
    word += ch
    hasWord = true
  }
  flushWord()
  return segments
}

/** Brand mark of the program a shell command runs, skipping leading `cd` and env assignments. */
export function getCommandKindIcon(command: string): FC<{ className?: string }> | undefined {
  for (const tokens of splitShellCommandSegments(command)) {
    const words = tokens.filter((word) => word && !ENV_ASSIGNMENT_PATTERN.test(word))
    const program = words[0]?.split('/').at(-1)
    if (!program || program === 'cd') continue
    return COMMAND_BRAND_ICONS.find(([pattern]) => pattern.test(program))?.[1]
  }
  return undefined
}

function getToolNameClassName(variant: ToolHeaderProps['variant'], flat = false): string {
  return [
    'items-center gap-1.5',
    variant === 'collapse-label' &&
      !flat &&
      'font-normal text-muted-foreground group-hover/tool-group-trigger:text-foreground [&_.tool-icon]:text-foreground-tertiary',
    flat && 'shrink-0 font-normal text-foreground',
    variant === 'standalone' && 'font-medium text-foreground [&_.tool-icon]:text-primary'
  ]
    .filter(Boolean)
    .join(' ')
}

function getToolIconClassName(isIconBreathing: boolean): string {
  return ['tool-icon inline-flex shrink-0 items-center', isIconBreathing && 'animate-pulse'].filter(Boolean).join(' ')
}

// ============ MCP Tool sub-renderer ============

interface McpToolHeaderProps {
  tool: McpTool
  intent?: string
  description?: ReactNode
  stats?: ReactNode
  showStatus: boolean
  status?: ToolStatus
  hasError: boolean
  shimmer: boolean
  Container: typeof HeaderContainer
  variant: ToolHeaderProps['variant']
}

const McpToolHeader: FC<McpToolHeaderProps> = ({
  tool,
  intent,
  description,
  stats,
  showStatus,
  status,
  hasError,
  shimmer,
  Container,
  variant
}) => {
  const { t } = useTranslation()
  const { isToolAutoApproved } = useOptionalMessageListUi() ?? {}
  const autoApproved = isToolAutoApproved?.(tool) ?? false
  const isIconBreathing = variant === 'collapse-label' && isActiveStatus(status)
  const flat = useFlatLabel(variant)

  return (
    <Container className={flat ? 'w-full gap-1.5' : undefined}>
      <ToolName className={getToolNameClassName(variant, flat)}>
        <span className={getToolIconClassName(isIconBreathing)}>
          <Wrench size={14} />
        </span>
        {shimmer ? (
          <PlaceholderShimmerText className="name min-w-0 max-w-full truncate">
            {tool.serverName} : {tool.name}
          </PlaceholderShimmerText>
        ) : (
          <span className="name min-w-0 max-w-full truncate">
            {tool.serverName} : {tool.name}
          </span>
        )}
        {autoApproved && (
          <Tooltip content={t('message.tools.autoApproveEnabled')}>
            <ShieldCheck size={14} color="var(--primary)" />
          </Tooltip>
        )}
      </ToolName>
      {flat && intent && (
        <>
          <FlatSeparator />
          <span
            data-testid="tool-intent"
            title={intent}
            className="min-w-0 shrink truncate text-[13px] text-foreground">
            {intent}
          </span>
        </>
      )}
      {flat && description && <FlatSeparator />}
      {description && (
        <Description className={flat ? cn(FLAT_DETAIL_CLASS, intent && 'flex-1') : undefined}>
          {description}
        </Description>
      )}
      {stats && <Stats>{stats}</Stats>}
      {showStatus && status && (
        <StatusWrapper>
          <ToolStatusIndicator status={status} hasError={hasError} />
        </StatusWrapper>
      )}
    </Container>
  )
}

// ============ Main Component ============

const ToolHeader: FC<ToolHeaderProps> = ({
  toolResponse,
  label: propLabel,
  toolName: propToolName,
  args: propArgs,
  icon: propIcon,
  params,
  stats,
  status: propStatus,
  hasError: propHasError,
  showStatus = true,
  shimmer = false,
  variant = 'standalone'
}) => {
  const { t } = useTranslation()
  const isStreaming = useIsStreaming()

  const tool = toolResponse?.tool

  const toolName = propToolName || tool?.name || 'Tool'

  const status = propStatus || toolResponse?.status
  const hasError = propHasError ?? toolResponse?.response?.isError === true
  const args = toolResponse?.arguments ?? propArgs
  const activity = getReadableToolActivity(toolName, args, isStreaming || isActiveStatus(status), t)
  const commandPreview = getCommandPreview(toolName, args)
  const isIconBreathing = variant === 'collapse-label' && isActiveStatus(status)
  const flat = useFlatLabel(variant)
  // Flat command rows pair the semantic activity label with the brand mark, inline intent, and raw command.
  const flatCommandActivityLabel =
    flat && commandPreview && activity
      ? activity.description && !activity.description.toLocaleLowerCase().includes(activity.label.toLocaleLowerCase())
        ? `${activity.label} ${activity.description}`
        : (activity.description ?? activity.label)
      : undefined
  const displayLabel = propLabel ?? flatCommandActivityLabel ?? activity?.label ?? getAgentToolLabel(toolName, t)
  const description = flatCommandActivityLabel
    ? undefined
    : (params ?? activity?.description ?? getToolDescription(toolName, args, t))
  const rawFlatIntent = flat ? getFlatToolIntent(args, Boolean(commandPreview)) : undefined
  const flatIntent =
    rawFlatIntent && rawFlatIntent !== commandPreview?.fullText && rawFlatIntent !== commandPreview?.text
      ? rawFlatIntent
      : undefined
  const CommandKindIcon = flat && commandPreview ? getCommandKindIcon(commandPreview.fullText) : undefined

  const Container = variant === 'standalone' ? HeaderContainer : LabelContainer

  if (tool?.type === 'mcp') {
    return (
      <McpToolHeader
        tool={tool as McpTool}
        intent={flatIntent}
        description={description}
        stats={stats}
        showStatus={showStatus}
        status={status}
        hasError={hasError}
        shimmer={shimmer}
        Container={Container}
        variant={variant}
      />
    )
  }

  return (
    <Container className={flat ? 'w-full gap-1.5' : undefined}>
      <ToolName className={getToolNameClassName(variant, flat)}>
        {variant !== 'collapse-label' && (
          <span className={getToolIconClassName(isIconBreathing)}>{propIcon || getAgentToolIcon(toolName)}</span>
        )}
        {shimmer ? (
          <PlaceholderShimmerText className="name min-w-0 max-w-full truncate">{displayLabel}</PlaceholderShimmerText>
        ) : (
          <span className="name min-w-0 max-w-full truncate">{displayLabel}</span>
        )}
      </ToolName>
      {CommandKindIcon && <CommandKindIcon className="size-3.5 shrink-0" />}
      {flatIntent && (
        <>
          <FlatSeparator />
          <span
            data-testid="tool-intent"
            title={flatIntent}
            className="min-w-0 shrink truncate text-[13px] text-foreground">
            {flatIntent}
          </span>
        </>
      )}
      {flat && (description || commandPreview) && <FlatSeparator />}
      {description && (
        <Description className={flat ? cn(FLAT_DETAIL_CLASS, flatIntent && 'flex-1') : undefined}>
          {description}
        </Description>
      )}
      {commandPreview && <CommandPreview text={commandPreview.text} fullText={commandPreview.fullText} flat={flat} />}
      {stats && <Stats>{stats}</Stats>}
      {showStatus && status && (
        <StatusWrapper>
          <ToolStatusIndicator status={status} hasError={hasError} />
        </StatusWrapper>
      )}
    </Container>
  )
}

export default memo(ToolHeader)
