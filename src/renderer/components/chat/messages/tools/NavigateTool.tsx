import { Compass } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { getNodeText } from '@renderer/utils/reactNodeText'
import { cn } from '@renderer/utils/style'

import { useOptionalMarkdownActions } from '../MessageListProvider'
import { TOOL_LINK_CLASS } from './shared/toolActionStyles'
export { isKnownNavigationPath } from '@shared/utils/navigationPath'

interface NavigateToolInput {
  path?: string
  query?: Record<string, string>
}

const ROUTE_LABEL_KEYS: Record<string, string> = {
  // Top-level pages
  '/app': 'title.home',
  '/app/browser': 'settings.browser.title',
  '/app/file-preview': 'common.preview',
  '/app/plugins': 'settings.plugins.title',
  '/app/release-notes': 'settings.about.releases.title',
  '/app/chat': 'agent.session.group.conversation',
  '/app/scheduled-tasks': 'settings.scheduledTasks.title',
  '/app/paintings': 'title.paintings',
  '/app/translate': 'title.translate',
  '/app/files': 'title.files',
  '/app/notes': 'title.notes',
  '/app/knowledge': 'title.knowledge',
  '/app/mini-app': 'title.apps',
  '/app/local-agents': 'local_agents.title',
  '/app/code': 'title.code',
  '/app/api-gateway': 'apiGateway.title',
  '/app/phone-remote': 'deviceConnections.title',
  '/app/usage': 'settings.usage.title',
  '/app/archive': 'settings.data.trash.title',
  '/app/launchpad': 'title.launchpad',
  '/app/agents': 'agent.sidebar_title',
  '/app/marketplace': 'extensions.title',
  '/app/marketplace/plugins': 'settings.plugins.title',
  '/app/marketplace/skills': 'settings.skills.title',
  '/app/marketplace/mcp': 'settings.mcp.title',
  '/app/marketplace/sources': 'extensions.nav.sources',

  // Settings pages
  '/settings': 'title.settings',
  '/settings/archive': 'settings.data.trash.title',
  '/settings/browser': 'settings.browser.title',
  '/settings/computer-use': 'settings.computerUse.title',
  '/settings/gen-ui': 'settings.genUi.title',
  '/settings/local-agents': 'local_agents.title',
  '/settings/plugins': 'settings.plugins.title',
  '/settings/prompts': 'settings.prompts.title',
  '/settings/scheduled-tasks': 'settings.scheduledTasks.title',
  '/settings/screenshot': 'settings.screenshot.title',
  '/settings/search': 'common.search',
  '/settings/subscription': 'settings.subscription.title',
  '/settings/system': 'settings.system.title',
  '/settings/voice': 'settings.voice.title',
  '/settings/general': 'settings.general.common.title',
  '/settings/provider': 'settings.provider.title',
  '/settings/model': 'settings.model',
  '/settings/local-models': 'settings.dependencies.localModels.title',
  '/settings/appearance': 'settings.appearance.title',
  '/settings/notifications': 'settings.notification.title',
  '/settings/data': 'settings.data.title',
  '/settings/mcp': 'agent.settings.toolsMcp.mcp.tab',
  '/settings/websearch': 'settings.tool.websearch.title',
  '/settings/api-gateway': 'apiGateway.title',
  '/settings/device-connections': 'deviceConnections.title',
  '/settings/file-processing': 'settings.tool.file_processing.features.document_to_markdown.title',
  '/settings/ocr': 'settings.tool.file_processing.features.image_to_text.title',
  '/settings/shortcut': 'settings.shortcuts.title',
  '/settings/quick-assistant': 'settings.quickAssistant.title',
  '/settings/selection-assistant': 'selection.name',
  '/settings/labs': 'settings.labs.title',
  '/settings/about': 'settings.about.label',
  '/settings/channels': 'settings.channels.title',
  '/settings/code-execution': 'chat.settings.code_execution.title',
  '/settings/dependencies': 'settings.dependencies.title',
  '/settings/skills': 'settings.skills.title',
  '/settings/usage': 'settings.usage.title',
  '/settings/profile': 'settings.profile.title',

  // MCP sub-pages
  '/settings/mcp/servers': 'settings.mcp.title',
  '/settings/mcp/builtin': 'settings.mcp.builtinServers',
  '/settings/mcp/marketplaces': 'settings.mcp.marketplaces',
  '/settings/mcp/npx-search': 'settings.mcp.searchNpx',
  '/settings/mcp/mcp-install': 'settings.mcp.install',
  '/settings/mcp/settings': 'settings.mcp.system'
}

// Sorted by path length descending for longest prefix match
const SORTED_ROUTES = Object.entries(ROUTE_LABEL_KEYS).sort((a, b) => b[0].length - a[0].length)

function getRouteLabelKey(path: string): string {
  if (ROUTE_LABEL_KEYS[path]) return ROUTE_LABEL_KEYS[path]

  const cleanPath = path.split('?')[0]
  if (ROUTE_LABEL_KEYS[cleanPath]) return ROUTE_LABEL_KEYS[cleanPath]

  for (const [route, labelKey] of SORTED_ROUTES) {
    if (cleanPath.startsWith(route + '/') || cleanPath === route) return labelKey
  }

  return 'common.open'
}

function splitPathAndSearch(value: string) {
  const index = value.indexOf('?')
  return index === -1
    ? { pathname: value, search: undefined }
    : { pathname: value.slice(0, index), search: value.slice(index + 1) }
}

function decodeSegment(segment: string) {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function areSameRoutePathnames(a: string, b: string) {
  if (a === b) return true

  // Decode after splitting so an encoded slash stays within its segment.
  const left = a.split('/')
  const right = b.split('/')
  return left.length === right.length && left.every((segment, i) => decodeSegment(segment) === decodeSegment(right[i]))
}

function canonicalizeSearch(search: string | undefined, query?: Record<string, string>) {
  // Match Link's last-value-wins behavior for repeated keys.
  const values = new Map(new URLSearchParams(search))
  for (const [key, value] of Object.entries(query ?? {})) {
    if (typeof value === 'string') values.set(key, value)
  }
  const params = new URLSearchParams([...values])
  params.sort()
  return params.toString()
}

function isDestinationLabel(text: string, basePath: string, query?: Record<string, string>) {
  if (!basePath) return false

  const label = splitPathAndSearch(text)
  const target = splitPathAndSearch(basePath)
  if (!areSameRoutePathnames(label.pathname, target.pathname)) return false
  if (label.search === undefined) return true

  return canonicalizeSearch(label.search) === canonicalizeSearch(target.search, query)
}

/**
 * In-app route navigation button rendered either inline within markdown prose
 * (`variant="inline"`) or as a standalone action card for navigate tool results (`variant="card"`).
 */
export function NavigateToolInline({
  input,
  output,
  children,
  variant = 'inline'
}: {
  children?: ReactNode
  input?: NavigateToolInput | Record<string, unknown>
  output?: unknown
  variant?: 'inline' | 'card'
}) {
  const typedInput = input as NavigateToolInput | undefined
  const basePath = typedInput?.path ?? ''
  const queryObj = typedInput?.query

  const labelKey = getRouteLabelKey(basePath)
  const { t } = useTranslation()

  const text = getNodeText(children).trim()
  const label = text && !isDestinationLabel(text, basePath, queryObj) ? children : t(labelKey)

  const outputText =
    output && typeof output === 'string'
      ? output
      : Array.isArray(output)
        ? (output as Array<{ text?: string }>)
            .map((o) => o?.text)
            .filter(Boolean)
            .join('')
        : ''
  const isSuccess = outputText.includes('Navigate link created')

  const navigateToRoute = useOptionalMarkdownActions()?.navigateToRoute
  const canNavigate = Boolean(basePath && navigateToRoute)

  const handleClick = () => {
    if (!basePath || !navigateToRoute) return
    void navigateToRoute({ path: basePath, query: queryObj })
  }

  if (variant === 'card') {
    return (
      <button
        onClick={handleClick}
        disabled={!canNavigate}
        className="my-1 inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border-subtle bg-card px-2.5 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-card"
        type="button">
        <Compass aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
        <span>{label}</span>
        {isSuccess && <span className="text-success">✓</span>}
      </button>
    )
  }

  return (
    <button
      onClick={handleClick}
      disabled={!canNavigate}
      className={cn(
        'inline box-decoration-clone align-baseline transition-colors',
        canNavigate
          ? TOOL_LINK_CLASS
          : '-mx-1 cursor-not-allowed rounded-sm px-1 py-0.5 text-sm font-normal text-muted-foreground'
      )}
      type="button">
      <Compass aria-hidden="true" className="mr-1 inline-block size-[0.95em] align-[-0.14em]" strokeWidth={1.75} />
      <span>{label}</span>
    </button>
  )
}
