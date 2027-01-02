import type { CSSProperties } from 'react'

import { resolveProviderIconRef, useIcon } from '@cherrystudio/ui/icons'
import { type ProviderAvatarDisplayContext, ProviderAvatarPrimitive } from '@renderer/components/ProviderAvatar'
import type { Provider } from '@shared/data/types/provider'

interface ProviderAvatarProps {
  provider: Pick<Provider, 'id' | 'name' | 'logo' | 'logoSrc' | 'presetProviderId'>
  size?: number
  className?: string
  style?: CSSProperties
  displayContext?: ProviderAvatarDisplayContext
}

export type ProviderAvatarResolution =
  | { kind: 'custom'; logo: string }
  | { kind: 'bundled'; iconId: string }
  | { kind: 'fallback-custom'; sentinelId: string }
  | { kind: 'fallback-preset'; presetId: string }

/**
 * Pure avatar decision for preset-identity collisions. Mirrors
 * `getModelDrawerMode`: unlinked rows (`presetProviderId == null`) never
 * resolve the bundled icon via the raw id, so a pre-existing custom
 * `modelrush` row keeps its saved logo (or initials) instead of the new
 * preset brand.
 *
 * For linked rows, prefer the row's own id icon (seeded `zai` keeps the
 * dedicated `z-ai` mark) and fall back to the persisted preset id for
 * derived instances (`id != preset` with no own icon, e.g. `my-rush`).
 */
export function resolveProviderAvatarResolution(
  provider: Pick<Provider, 'id' | 'logo' | 'logoSrc' | 'presetProviderId'>
): ProviderAvatarResolution {
  const customLogo = provider.logo ?? provider.logoSrc
  if (customLogo) {
    return { kind: 'custom', logo: customLogo }
  }
  const presetId = provider.presetProviderId
  if (presetId) {
    if (resolveProviderIconRef(provider.id)) {
      return { kind: 'bundled', iconId: provider.id }
    }
    if (resolveProviderIconRef(presetId)) {
      return { kind: 'bundled', iconId: presetId }
    }
    return { kind: 'fallback-preset', presetId }
  }
  return { kind: 'fallback-custom', sentinelId: `custom:${provider.id}` }
}

export function ProviderAvatar({ provider, size, className, style, displayContext }: ProviderAvatarProps) {
  // Single source of truth for preset-identity collisions: unlinked rows
  // (`presetProviderId == null`) never resolve the bundled icon via the raw
  // id, so a pre-existing custom `modelrush` row keeps its saved logo (or
  // initials) instead of the new preset brand.
  const resolution = resolveProviderAvatarResolution(provider)
  // Existence is decided synchronously from the ref (meta catalog); only the
  // component itself loads async, so the branch below never flip-flops.
  const bundledIconId = resolution.kind === 'bundled' ? resolution.iconId : undefined
  const bundledIconRef = bundledIconId ? resolveProviderIconRef(bundledIconId) : undefined
  const systemIcon = useIcon(bundledIconRef)
  // Custom rows carry either a preset brand key (`icon:<id>` on `logo`) or a
  // main-resolved uploaded-logo URL (`logoSrc`). The primitive dispatches on
  // both. Preserve the saved logo first so unlinked colliding rows (and derived
  // instances with user customization) never lose it to a bundled icon.
  if (resolution.kind === 'custom') {
    // `customLogo` is truthy, so the primitive skips its own id-based catalog
    // lookup and renders the saved logo (or explicit `icon:` brand pick).
    return (
      <ProviderAvatarPrimitive
        providerId={provider.id}
        providerName={provider.name}
        logo={resolution.logo}
        size={size}
        className={className}
        style={style}
        displayContext={displayContext}
      />
    )
  }

  if (resolution.kind === 'bundled' && bundledIconRef) {
    return (
      <ProviderAvatarPrimitive
        providerId={resolution.iconId}
        providerName={provider.name}
        logo={systemIcon}
        size={size}
        className={className}
        style={style}
        displayContext={displayContext}
      />
    )
  }

  // Unlinked custom row without a saved logo: never resolve the bundled icon
  // via the raw id. The primitive resolves via `providerId` when `logo` is
  // falsy, so pass a sentinel that cannot match the catalog and fall back to
  // initials instead of a colliding preset icon.
  if (resolution.kind === 'fallback-custom') {
    return (
      <ProviderAvatarPrimitive
        providerId={resolution.sentinelId}
        providerName={provider.name}
        size={size}
        className={className}
        style={style}
        displayContext={displayContext}
      />
    )
  }

  return (
    <ProviderAvatarPrimitive
      providerId={
        resolution.kind === 'fallback-preset'
          ? resolution.presetId
          : resolution.kind === 'bundled'
            ? resolution.iconId
            : provider.id
      }
      providerName={provider.name}
      size={size}
      className={className}
      style={style}
      displayContext={displayContext}
    />
  )
}
