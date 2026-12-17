import { Blocks } from 'lucide-react'
import { type FC, useMemo } from 'react'

import {
  appLaunchpadPageSlot,
  type PluginIconComponent,
  type PluginIconDescriptor,
  type PluginIconProps,
  type PluginSvgIcon,
  resolvePluginSvgIconSrc
} from '@cherrystudio/plugin-sdk/ui'
import {
  type UiPluginRegistry,
  uiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'
import { cn } from '@renderer/utils/style'

export interface RenderPluginIconProps {
  readonly icon?: PluginIconComponent
  readonly svgIcon?: PluginSvgIcon
  readonly variant?: 'tile' | 'glyph'
  readonly prefer?: 'icon' | 'svgIcon'
  readonly size?: number
  readonly strokeWidth?: number
  readonly className?: string
  readonly fallback?: PluginIconComponent
}

/**
 * Shared renderer for plugin-contributed icons (`Lucide`/React component `icon`
 * and/or safe `svgIcon` artwork across Launchpad tiles, Sidebar shortcuts, Tabs,
 * right-panel launchers, and Plugin Settings).
 */
export function PluginIcon({
  icon,
  svgIcon,
  variant = 'glyph',
  prefer,
  size,
  strokeWidth,
  className,
  fallback = Blocks
}: RenderPluginIconProps) {
  const svgSrc = svgIcon ? resolvePluginSvgIconSrc(svgIcon) : null
  const effectivePrefer = prefer ?? (variant === 'tile' ? 'svgIcon' : 'icon')
  const useSvg = Boolean(svgSrc && (effectivePrefer === 'svgIcon' || !icon))

  if (variant === 'tile') {
    if (useSvg && svgSrc) {
      return (
        <img
          src={svgSrc}
          alt=""
          draggable={false}
          className={cn('size-full object-contain [color-scheme:light] dark:[color-scheme:dark]', className)}
        />
      )
    }
    const IconComponent = icon ?? fallback
    return (
      <IconComponent
        size={size ?? 28}
        strokeWidth={strokeWidth ?? 1.75}
        className={cn('text-foreground/80', className)}
      />
    )
  }

  if (useSvg && svgSrc) {
    return (
      <img
        src={svgSrc}
        alt=""
        draggable={false}
        style={size !== undefined ? { width: size, height: size } : undefined}
        className={cn(
          'shrink-0 rounded-[4px] object-contain select-none [color-scheme:light] dark:[color-scheme:dark]',
          className
        )}
      />
    )
  }

  const IconComponent = icon ?? fallback
  return <IconComponent size={size} strokeWidth={strokeWidth ?? 1.6} className={className} />
}

export function createPluginIconComponent(
  descriptor: PluginIconDescriptor,
  options?: { readonly prefer?: 'icon' | 'svgIcon' }
): FC<PluginIconProps> {
  return function ResolvedPluginIcon(props: PluginIconProps) {
    return (
      <PluginIcon
        icon={descriptor.icon}
        svgIcon={descriptor.svgIcon}
        variant="glyph"
        prefer={options?.prefer}
        {...props}
      />
    )
  }
}

export function PluginPageTabIcon({
  pluginId,
  pageId,
  size,
  strokeWidth = 1.6,
  className,
  registry = uiPluginRegistry
}: {
  readonly pluginId: string
  readonly pageId: string
  readonly size?: number
  readonly strokeWidth?: number
  readonly className?: string
  readonly registry?: UiPluginRegistry
}) {
  const snapshot = useUiPluginRegistrySnapshot(registry)
  const entry = useMemo(() => {
    void snapshot.version
    return registry
      .getExtensions(appLaunchpadPageSlot)
      .find((item) => item.pluginId === pluginId && item.contribution.id === pageId)
  }, [pageId, pluginId, registry, snapshot.version])

  return (
    <PluginIcon
      icon={entry?.contribution.icon}
      svgIcon={entry?.contribution.svgIcon}
      variant="glyph"
      size={size}
      strokeWidth={strokeWidth}
      className={className}
    />
  )
}
