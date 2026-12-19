import { BrainCircuit, type LucideIcon, CodeXml, Folder, Globe, Network, NotebookPen, Workflow } from 'lucide-react'
import { type ReactNode, useId } from 'react'

import { type IconRef, providerIconRef, useIcon } from '@cherrystudio/ui/icons'
import brave from '@renderer/assets/images/mcp/brave.svg'
import didi from '@renderer/assets/images/mcp/didi.svg'
import qveris from '@renderer/assets/images/mcp/qveris.webp'
import { McpLogo } from '@renderer/components/icons/SvgIcon'
import { cn } from '@renderer/utils/style'
import { getWebSearchProviderIconRef } from '@renderer/utils/webSearchProviderMeta'
import type { McpConnector } from '@shared/ai/tools/mcpConnector'
import { WEB_SEARCH_PROVIDER_PRESET_MAP, WebSearchProviderIdSchema } from '@shared/data/presets/webSearchProviders'
import { isPlainRecord } from '@shared/utils/type'

function ProviderMark({ iconRef, fallback }: { iconRef?: IconRef; fallback: ReactNode }) {
  const Icon = useIcon(iconRef)
  if (!Icon || !iconRef) return fallback

  // Light catalog tiles put the background first. Keep luminance masks intact in dark mode.
  return (
    <Icon
      variant="light"
      data-provider-mark={iconRef.key}
      aria-hidden
      width={14}
      height={14}
      viewBox={iconRef.key === 'serpkite' ? '0 0 120 120' : '15 15 90 90'}
      className={cn(
        'shrink-0 [&>path:first-child]:hidden [&_rect]:hidden [&_path:not(mask_*)]:fill-current',
        // These two marks have a solid disc beneath the foreground artwork.
        (iconRef.key === 'duck' || iconRef.key === 'yuanbao') && '[&_g[mask]>path:first-child]:hidden',
        iconRef.key === 'yuanbao' && '[&_g[mask]>path:nth-child(2)]:opacity-50'
      )}
    />
  )
}

function getWebProviderId(output: unknown) {
  if (!Array.isArray(output) || !isPlainRecord(output[0])) return undefined
  const { data: id } = WebSearchProviderIdSchema.safeParse(output[0].webProviderId)
  if (!id || id === 'fetch' || !output.every((item) => isPlainRecord(item) && item.webProviderId === id)) {
    return undefined
  }
  return id
}

export function WebProviderMark({
  output,
  fallback,
  accessibleNameFallback
}: {
  output: unknown
  fallback: ReactNode
  accessibleNameFallback?: string
}) {
  const id = getWebProviderId(output)
  return (
    <>
      {id ? <ProviderMark iconRef={getWebSearchProviderIconRef(id)} fallback={fallback} /> : fallback}
      {accessibleNameFallback && (
        <span className="sr-only">{id ? WEB_SEARCH_PROVIDER_PRESET_MAP[id].name : accessibleNameFallback}</span>
      )}
    </>
  )
}

const artwork = { brave, didi, qveris }

function MarketplaceMark({ connector }: { connector: keyof typeof artwork }) {
  const id = useId()
  // Marketplace artwork is opaque. Use its luminance to paint only the symbol in currentColor.
  return (
    <svg width={14} height={14} viewBox="0 0 14 14" data-provider-mark={connector} aria-hidden>
      <mask id={id}>
        <image
          href={artwork[connector]}
          width={14}
          height={14}
          className={connector === 'qveris' ? 'contrast-150' : 'invert contrast-200'}
        />
      </mask>
      <rect width={14} height={14} fill="currentColor" mask={`url(#${id})`} />
    </svg>
  )
}

const connectorIcons = {
  browser: Globe,
  fetch: Globe,
  filesystem: Folder,
  memory: BrainCircuit,
  python: CodeXml,
  sequentialThinking: Workflow,
  hub: Network,
  flomo: NotebookPen
} satisfies Partial<Record<McpConnector, LucideIcon>>

export function McpMark({ connector }: { connector?: string }) {
  const fallback = <McpLogo width={14} height={14} />
  if (!connector) return fallback
  if (connector === 'brave' || connector === 'didi' || connector === 'qveris')
    return <MarketplaceMark connector={connector} />
  if (Object.hasOwn(connectorIcons, connector)) {
    const Icon = connectorIcons[connector as keyof typeof connectorIcons]
    return <Icon size={14} />
  }
  const iconRef =
    connector === 'dify' || connector === 'kling' ? providerIconRef(connector) : getWebSearchProviderIconRef(connector)
  return <ProviderMark iconRef={iconRef} fallback={fallback} />
}
