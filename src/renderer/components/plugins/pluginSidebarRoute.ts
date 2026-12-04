export interface PluginSidebarPageTarget {
  readonly pluginId: string
  readonly pageId: string
}

const PLUGIN_PAGE_PREFIX = '/app/plugins/'

export function buildPluginPageUrl(pluginId: string, pageId: string): string {
  return `${PLUGIN_PAGE_PREFIX}${encodeURIComponent(pluginId)}/${encodeURIComponent(pageId)}`
}

export function parsePluginPagePathname(pathname: string): PluginSidebarPageTarget | null {
  if (!pathname.startsWith(PLUGIN_PAGE_PREFIX)) return null
  const rest = pathname.slice(PLUGIN_PAGE_PREFIX.length)
  const segments = rest.split('/').filter(Boolean)
  if (segments.length !== 2) return null
  try {
    return {
      pluginId: decodeURIComponent(segments[0]),
      pageId: decodeURIComponent(segments[1])
    }
  } catch {
    return null
  }
}
