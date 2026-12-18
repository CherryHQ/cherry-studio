import { Avatar, AvatarFallback, AvatarImage } from '@cherrystudio/ui'
import type { McpServer } from '@shared/data/types/mcpServer'
import { isBuiltinMcpServerName } from '@shared/utils/mcp'

import { BuiltinMcpIcon } from './BuiltinMcpIcon'

type McpServerIconSource = Pick<McpServer, 'name' | 'logoUrl' | 'reference' | 'providerUrl' | 'registryUrl' | 'baseUrl'>

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com', 'raw.githubusercontent.com'])

/** GitHub avatar of the repository owner named by the first GitHub link on the server. */
export function getMcpServerRepoAvatarUrl(server: McpServerIconSource): string | null {
  for (const link of [server.reference, server.providerUrl, server.registryUrl, server.baseUrl]) {
    if (!link) continue
    try {
      const url = new URL(link)
      const owner = url.pathname.split('/').find(Boolean)
      if (GITHUB_HOSTS.has(url.hostname) && owner) return `https://github.com/${owner}.png?size=96`
    } catch {
      // Not an absolute URL; try the next link.
    }
  }
  return null
}

/**
 * 40px icon tile for an MCP server row: the built-in Discover icon, then the server logo, then the
 * repository owner's GitHub avatar, then a monogram of the name without its npm-style scope.
 */
export function McpServerIcon({ server }: { server: McpServerIconSource }) {
  if (isBuiltinMcpServerName(server.name)) return <BuiltinMcpIcon name={server.name} />
  const src = server.logoUrl || getMcpServerRepoAvatarUrl(server)
  const label = server.name.split('/').pop() || server.name
  const monogram = ([...label.replace(/^[^\p{L}\p{N}]+/u, '')][0] ?? '?').toLocaleUpperCase()
  return (
    <Avatar className="size-10 shrink-0 rounded-xl border border-border-subtle" aria-hidden="true">
      {src ? <AvatarImage src={src} alt="" className="object-cover" /> : null}
      <AvatarFallback className="rounded-[inherit] bg-background text-base font-medium text-muted-foreground">
        {monogram}
      </AvatarFallback>
    </Avatar>
  )
}
