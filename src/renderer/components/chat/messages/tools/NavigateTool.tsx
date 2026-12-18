import { Compass } from 'lucide-react'
import { type ComponentProps, isValidElement, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { getNodeText } from '@renderer/utils/reactNodeText'

import { useOptionalMessageListActions } from '../MessageListProvider'
export { isKnownNavigationPath } from '@shared/utils/navigationPath'

interface NavigateToolInput {
  path?: string
  query?: Record<string, string>
}

const ROUTE_LABELS: Record<string, { icon: string; labelKey: string }> = {
  // Top-level pages
  '/app': { icon: '🏠', labelKey: 'title.home' },
  '/app/browser': { icon: '🌐', labelKey: 'settings.browser.title' },
  '/app/file-preview': { icon: '📄', labelKey: 'common.preview' },
  '/app/plugins': { icon: '🧩', labelKey: 'settings.plugins.title' },
  '/app/release-notes': { icon: '✨', labelKey: 'settings.about.releases.title' },
  '/app/chat': { icon: '💬', labelKey: 'agent.session.group.conversation' },
  '/app/scheduled-tasks': { icon: '⏰', labelKey: 'settings.scheduledTasks.title' },
  '/app/paintings': { icon: '🎨', labelKey: 'title.paintings' },
  '/app/translate': { icon: '🌐', labelKey: 'title.translate' },
  '/app/files': { icon: '📁', labelKey: 'title.files' },
  '/app/notes': { icon: '📝', labelKey: 'title.notes' },
  '/app/knowledge': { icon: '📚', labelKey: 'title.knowledge' },
  '/app/mini-app': { icon: '📦', labelKey: 'title.apps' },
  '/app/local-agents': { icon: '💻', labelKey: 'local_agents.title' },
  '/app/code': { icon: '💻', labelKey: 'title.code' },
  '/app/api-gateway': { icon: '🌐', labelKey: 'apiGateway.title' },
  '/app/usage': { icon: '📊', labelKey: 'settings.usage.title' },
  '/app/launchpad': { icon: '🚀', labelKey: 'title.launchpad' },
  '/app/agents': { icon: '🤖', labelKey: 'agent.sidebar_title' },
  '/app/marketplace': { icon: '🧩', labelKey: 'extensions.title' },
  '/app/marketplace/plugins': { icon: '🧩', labelKey: 'settings.plugins.title' },
  '/app/marketplace/skills': { icon: '🧰', labelKey: 'settings.skills.title' },
  '/app/marketplace/mcp': { icon: '🔌', labelKey: 'settings.mcp.title' },
  '/app/marketplace/sources': { icon: '🌐', labelKey: 'extensions.nav.sources' },

  // Settings pages
  '/settings': { icon: '⚙️', labelKey: 'title.settings' },
  '/settings/archive': { icon: '🗄️', labelKey: 'settings.data.trash.title' },
  '/settings/browser': { icon: '🌐', labelKey: 'settings.browser.title' },
  '/settings/computer-use': { icon: '🖱️', labelKey: 'settings.computerUse.title' },
  '/settings/gen-ui': { icon: '🧩', labelKey: 'settings.genUi.title' },
  '/settings/local-agents': { icon: '💻', labelKey: 'local_agents.title' },
  '/settings/plugins': { icon: '🧩', labelKey: 'settings.plugins.title' },
  '/settings/prompts': { icon: '⚡', labelKey: 'settings.prompts.title' },
  '/settings/scheduled-tasks': { icon: '⏰', labelKey: 'settings.scheduledTasks.title' },
  '/settings/screenshot': { icon: '📸', labelKey: 'settings.screenshot.title' },
  '/settings/search': { icon: '🔍', labelKey: 'common.search' },
  '/settings/subscription': { icon: '💳', labelKey: 'settings.subscription.title' },
  '/settings/system': { icon: '⚙️', labelKey: 'settings.system.title' },
  '/settings/voice': { icon: '🎙️', labelKey: 'settings.voice.title' },
  '/settings/general': { icon: '⚙️', labelKey: 'settings.general.common.title' },
  '/settings/provider': { icon: '🔑', labelKey: 'settings.provider.title' },
  '/settings/model': { icon: '🤖', labelKey: 'settings.model' },
  '/settings/local-models': { icon: '📦', labelKey: 'settings.dependencies.localModels.title' },
  '/settings/appearance': { icon: '🎨', labelKey: 'settings.appearance.title' },
  '/settings/notifications': { icon: '🔔', labelKey: 'settings.notification.title' },
  '/settings/data': { icon: '💾', labelKey: 'settings.data.title' },
  '/settings/mcp': { icon: '🔌', labelKey: 'agent.settings.toolsMcp.mcp.tab' },
  '/settings/websearch': { icon: '🔍', labelKey: 'settings.tool.websearch.title' },
  '/settings/api-gateway': { icon: '🌐', labelKey: 'apiGateway.title' },
  '/settings/device-connections': { icon: '📱', labelKey: 'deviceConnections.title' },
  '/settings/file-processing': {
    icon: '📄',
    labelKey: 'settings.tool.file_processing.features.document_to_markdown.title'
  },
  '/settings/ocr': { icon: '🔤', labelKey: 'settings.tool.file_processing.features.image_to_text.title' },
  '/settings/shortcut': { icon: '⌨️', labelKey: 'settings.shortcuts.title' },
  '/settings/quick-assistant': { icon: '🪟', labelKey: 'settings.quickAssistant.title' },
  '/settings/selection-assistant': { icon: '✂️', labelKey: 'selection.name' },
  '/settings/labs': { icon: '🧪', labelKey: 'settings.labs.title' },
  '/settings/about': { icon: 'ℹ️', labelKey: 'settings.about.label' },
  '/settings/channels': { icon: '📡', labelKey: 'settings.channels.title' },
  '/settings/code-execution': { icon: '⚙️', labelKey: 'chat.settings.code_execution.title' },
  '/settings/dependencies': { icon: '🛠️', labelKey: 'settings.dependencies.title' },
  '/settings/skills': { icon: '🧰', labelKey: 'settings.skills.title' },
  '/settings/usage': { icon: '📊', labelKey: 'settings.usage.title' },
  '/settings/profile': { icon: '👤', labelKey: 'settings.profile.title' },

  // MCP sub-pages
  '/settings/mcp/servers': { icon: '📋', labelKey: 'settings.mcp.title' },
  '/settings/mcp/builtin': { icon: '📦', labelKey: 'settings.mcp.builtinServers' },
  '/settings/mcp/marketplaces': { icon: '🛒', labelKey: 'settings.mcp.marketplaces' },
  '/settings/mcp/npx-search': { icon: '🔍', labelKey: 'settings.mcp.searchNpx' },
  '/settings/mcp/mcp-install': { icon: '📥', labelKey: 'settings.mcp.install' },
  '/settings/mcp/settings': { icon: '⚙️', labelKey: 'settings.mcp.system' }
}

// Sorted by path length descending for longest prefix match
const SORTED_ROUTES = Object.entries(ROUTE_LABELS).sort((a, b) => b[0].length - a[0].length)

function getRouteInfo(path: string) {
  // Exact match first
  if (ROUTE_LABELS[path]) return ROUTE_LABELS[path]

  // Strip query string for matching
  const cleanPath = path.split('?')[0]
  if (ROUTE_LABELS[cleanPath]) return ROUTE_LABELS[cleanPath]

  // Longest prefix match
  for (const [route, info] of SORTED_ROUTES) {
    if (cleanPath.startsWith(route + '/') || cleanPath === route) return info
  }

  return { icon: '📍', labelKey: 'common.open' }
}

function inspectNavigationImages(children: ReactNode) {
  let hasRenderableImage = false
  const alts: string[] = []

  function visit(child: ReactNode) {
    if (Array.isArray(child)) {
      child.forEach(visit)
      return
    }
    if (!isValidElement<ComponentProps<'img'> & { node?: { tagName?: string } }>(child)) return

    const props = child.props
    if (props['aria-hidden'] === true || props['aria-hidden'] === 'true') return
    // Standalone Markdown image components can omit the syntax tree node.
    const standaloneImage =
      typeof child.type === 'function' && !props.node && typeof props.src === 'string' && typeof props.alt === 'string'
    if (child.type === 'img' || props.node?.tagName === 'img' || standaloneImage) {
      if (typeof props.src === 'string' && props.src.trim()) hasRenderableImage = true
      if (typeof props.alt === 'string' && props.alt.trim()) alts.push(props.alt.trim())
      return
    }
    visit(props.children)
  }

  visit(children)
  return { hasRenderableImage, imageAlt: alts.join(' ') }
}

/**
 * Inline navigate button rendered directly in message content.
 * Not a Collapse item — rendered as a simple clickable button.
 */
export function NavigateToolInline({
  input,
  output,
  children
}: {
  children?: ReactNode
  input?: NavigateToolInput | Record<string, unknown>
  output?: unknown
}) {
  const typedInput = input as NavigateToolInput | undefined
  const basePath = typedInput?.path ?? ''
  const queryObj = typedInput?.query

  // Build full path with query params
  let fullPath = basePath
  if (queryObj && typeof queryObj === 'object' && Object.keys(queryObj).length > 0) {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(queryObj)) {
      if (typeof value === 'string') {
        params.set(key, value)
      }
    }
    const qs = params.toString()
    if (qs) {
      fullPath = `${basePath}?${qs}`
    }
  }

  const routeInfo = getRouteInfo(fullPath)
  const { t } = useTranslation()

  const text = getNodeText(children).trim()
  const { hasRenderableImage, imageAlt } = inspectNavigationImages(children)
  const labelText = text || imageAlt
  const isPathOnlyText = labelText === basePath || labelText === fullPath
  const content = hasRenderableImage || text ? children : imageAlt
  const label = hasRenderableImage || (labelText && !isPathOnlyText) ? content : t(routeInfo.labelKey)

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

  const navigateToRoute = useOptionalMessageListActions()?.navigateToRoute

  const handleClick = () => {
    if (!basePath || !navigateToRoute) return
    void navigateToRoute({ path: basePath, query: queryObj })
  }

  return (
    <button
      aria-label={hasRenderableImage && !labelText ? t(routeInfo.labelKey) : undefined}
      // ImageViewer checks defaultPrevented before opening its preview.
      onClickCapture={hasRenderableImage ? (event) => event.preventDefault() : undefined}
      onClick={handleClick}
      disabled={!basePath || !navigateToRoute}
      className="my-1 inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-solid border-border bg-muted px-3 py-1.5 text-sm text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-muted"
      type="button">
      <Compass className="h-3.5 w-3.5 opacity-60" />
      <span
        className={
          hasRenderableImage
            ? 'inline-flex items-center gap-1 [&_img]:my-0! [&_img]:inline-block! [&_img]:cursor-pointer'
            : undefined
        }>
        {routeInfo.icon} {label}
      </span>
      {isSuccess && <span className="text-success">✓</span>}
    </button>
  )
}
