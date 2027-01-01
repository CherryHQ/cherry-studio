import type { MarketplaceResourceType, MarketplaceSearchParams } from '@renderer/types/marketplace'
import { MCP_PROVIDER_ENTRIES } from '@renderer/utils/mcpDiscovery'

export const EXTENSIONS_ROUTE_PREFIX = '/app/marketplace'

const MCP_PROVIDER_KEY_SET = new Set<string>(MCP_PROVIDER_ENTRIES.map((entry) => entry.key))

export function getMarketplaceResourceType({
  type,
  source,
  mcpView,
  mcpProvider
}: MarketplaceSearchParams): MarketplaceResourceType {
  if (type === 'skill' || type === 'agent') return type
  // A source without a type is a skill source.
  return source && !type && !mcpView && !mcpProvider ? 'skill' : 'plugin'
}

/** True when `url` points at the Extensions Center root or any of its nested sub-views. */
export function isExtensionsPath(url: string): boolean {
  const pathname = url.split(/[?#]/)[0]
  return pathname === EXTENSIONS_ROUTE_PREFIX || pathname.startsWith(`${EXTENSIONS_ROUTE_PREFIX}/`)
}

/** Rewrite retired `/settings/{mcp,skills,plugins}*` routes to their `/app/marketplace*` counterparts. */
export function redirectLegacyExtensionsPath(path: string): string {
  const match = /^([^?#]+)(.*)$/.exec(path)
  if (!match) return path
  const [, pathname, suffix] = match

  if (pathname === '/settings/mcp' || pathname === '/settings/mcp/' || pathname === '/settings/mcp/servers') {
    return `${EXTENSIONS_ROUTE_PREFIX}/mcp${suffix}`
  }
  if (pathname === '/settings/mcp/builtin') {
    return `${EXTENSIONS_ROUTE_PREFIX}?mcpView=curated`
  }
  if (pathname === '/settings/mcp/marketplaces') {
    return `${EXTENSIONS_ROUTE_PREFIX}?mcpView=sources`
  }
  if (pathname === '/settings/mcp/mcp-install' || pathname === '/settings/mcp/npx-search') {
    return `${EXTENSIONS_ROUTE_PREFIX}/mcp`
  }
  if (pathname.startsWith('/settings/mcp/settings/')) {
    const serverId = pathname.slice('/settings/mcp/settings/'.length)
    return serverId ? `${EXTENSIONS_ROUTE_PREFIX}/mcp/${serverId}${suffix}` : `${EXTENSIONS_ROUTE_PREFIX}/mcp${suffix}`
  }
  if (pathname.startsWith('/settings/mcp/')) {
    const subPath = pathname.slice('/settings/mcp/'.length)
    if (MCP_PROVIDER_KEY_SET.has(subPath)) {
      return `${EXTENSIONS_ROUTE_PREFIX}?mcpView=sources&mcpProvider=${subPath}`
    }
    return `${EXTENSIONS_ROUTE_PREFIX}/mcp`
  }

  if (pathname === '/settings/skills' || pathname === '/settings/skills/') {
    return `${EXTENSIONS_ROUTE_PREFIX}/skills${suffix}`
  }
  if (pathname.startsWith('/settings/skills/')) {
    const skillId = pathname.slice('/settings/skills/'.length)
    return skillId
      ? `${EXTENSIONS_ROUTE_PREFIX}/skills/${skillId}${suffix}`
      : `${EXTENSIONS_ROUTE_PREFIX}/skills${suffix}`
  }

  if (pathname === '/settings/plugins' || pathname === '/settings/plugins/') {
    return `${EXTENSIONS_ROUTE_PREFIX}/plugins${suffix}`
  }
  if (pathname.startsWith('/settings/plugins/')) {
    const pluginId = pathname.slice('/settings/plugins/'.length)
    return pluginId
      ? `${EXTENSIONS_ROUTE_PREFIX}/plugins/${pluginId}${suffix}`
      : `${EXTENSIONS_ROUTE_PREFIX}/plugins${suffix}`
  }

  return path
}
