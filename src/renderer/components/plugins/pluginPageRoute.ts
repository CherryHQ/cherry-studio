export interface PluginPageTarget {
  readonly pluginId: string
  readonly pageId: string
}

const PLUGIN_PAGE_PREFIX = '/app/plugins/'

export function buildPluginPageUrl(pluginId: string, pageId: string): string {
  return `${PLUGIN_PAGE_PREFIX}${encodeURIComponent(pluginId)}/${encodeURIComponent(pageId)}`
}

export function parsePluginPagePathname(pathname: string): PluginPageTarget | null {
  if (!pathname.startsWith(PLUGIN_PAGE_PREFIX)) return null
  const rest = pathname.slice(PLUGIN_PAGE_PREFIX.length)
  const segments = rest.split('/').filter(Boolean)
  if (segments.length !== 2) return null
  try {
    const pluginId = decodeURIComponent(segments[0])
    const pageId = decodeURIComponent(segments[1])
    if (!pluginId || !pageId) return null
    return { pluginId, pageId }
  } catch {
    return null
  }
}

export function encodePluginPageShortcutResourceId(pluginId: string, pageId: string): string {
  return `${encodeURIComponent(pluginId)}/${encodeURIComponent(pageId)}`
}

export function decodePluginPageShortcutResourceId(resourceId: string): PluginPageTarget | null {
  const segments = resourceId.split('/')
  if (segments.length !== 2 || !segments[0] || !segments[1]) return null
  try {
    const pluginId = decodeURIComponent(segments[0])
    const pageId = decodeURIComponent(segments[1])
    if (!pluginId || !pageId) return null
    return { pluginId, pageId }
  } catch {
    return null
  }
}
