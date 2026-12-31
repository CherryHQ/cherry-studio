function getNavigationPathSegments(value: string): string[] | undefined {
  if (!value.startsWith('/') || value.includes('?') || value.includes('#') || value.includes('\\')) return undefined

  const segments = value.slice(1).split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return undefined
  return segments
}

export function isAllowedNavigationPath(path: string, allowedRoutes: readonly string[]): boolean {
  const pathSegments = getNavigationPathSegments(path)
  if (!pathSegments) return false

  return allowedRoutes.some((route) => {
    const routeSegments = getNavigationPathSegments(route)
    if (!routeSegments) return false

    for (let index = 0; index < routeSegments.length; index++) {
      const routeSegment = routeSegments[index]
      if (routeSegment === '$') {
        return index === routeSegments.length - 1 && pathSegments.length > index
      }
      if (routeSegment.startsWith('$')) {
        if (!pathSegments[index]) return false
        continue
      }
      if (pathSegments[index] !== routeSegment) return false
    }

    return pathSegments.length === routeSegments.length
  })
}

/**
 * Routes that assistant output may open inside Cherry Studio.  Keep this list
 * shared with markdown linkification so route-shaped paths remain navigable on
 * every host platform (Windows paths otherwise require a drive or UNC prefix).
 */
const KNOWN_NAVIGATION_ROUTES = [
  '/app/browser',
  '/app/file-preview',
  '/app/plugins/$pluginId/$pageId',
  '/app/release-notes',
  '/app/scheduled-tasks',
  '/app/chat',
  '/app/paintings',
  '/app/marketplace',
  '/app/marketplace/scan',
  '/app/marketplace/plugins',
  '/app/marketplace/plugins/$pluginId',
  '/app/marketplace/plugins/$pluginId/$topicId',
  '/app/marketplace/skills',
  '/app/marketplace/skills/$skillId',
  '/app/marketplace/mcp',
  '/app/marketplace/mcp/$serverId',
  '/app/marketplace/sources',
  '/app/translate',
  '/app/files',
  '/app/notes',
  '/app/knowledge',
  '/app/mini-app',
  '/app/code',
  '/app/local-agents',
  '/app/launchpad',
  '/app/api-gateway',
  '/app/phone-remote',
  '/app/usage',
  '/app/archive',
  '/app/agents',
  '/settings/browser',
  '/settings/computer-use',
  '/settings/device-connections',
  '/settings/gen-ui',
  '/settings/plugins',
  '/settings/plugins/$pluginId',
  '/settings/prompts',
  '/settings/screenshot',
  '/settings/search',
  '/settings/subscription',
  '/settings/system',
  '/settings/voice',
  '/settings/general',
  '/settings/provider',
  '/settings/model',
  '/settings/local-models',
  '/settings/local-agents',
  '/settings/appearance',
  '/settings/notifications',
  '/settings/data',
  '/settings/archive',
  '/settings/mcp',
  '/settings/websearch',
  '/settings/api-gateway',
  '/settings/file-processing',
  '/settings/ocr',
  '/settings/shortcut',
  '/settings/quick-assistant',
  '/settings/selection-assistant',
  '/settings/labs',
  '/settings/about',
  '/settings/channels',
  '/settings/code-execution',
  '/settings/dependencies',
  '/settings/scheduled-tasks',
  '/settings/skills',
  '/settings/skills/$skillId',
  '/settings/usage',
  '/settings/profile',
  '/settings/mcp/servers',
  '/settings/mcp/builtin',
  '/settings/mcp/marketplaces',
  '/settings/mcp/npx-search',
  '/settings/mcp/mcp-install',
  '/settings/mcp/settings',
  '/app/mini-app/$appId',
  '/app/paintings/$',
  '/settings/mcp/$',
  '/settings/mcp/settings/$serverId',
  '/settings/scheduled-tasks/$taskId'
] as const

export function isKnownNavigationPath(path: string): boolean {
  return isAllowedNavigationPath(path.split('?')[0], KNOWN_NAVIGATION_ROUTES)
}
