import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ProviderAvatar, resolveProviderAvatarResolution } from '../ProviderAvatar'

vi.mock('@renderer/components/ProviderAvatar', () => ({
  ProviderAvatarPrimitive: (props: any) => (
    <div
      data-testid="provider-avatar-primitive"
      data-logo={typeof props.logo === 'string' ? props.logo : ''}
      data-provider-id={props.providerId ?? ''}
      data-provider-name={props.providerName ?? ''}
    />
  )
}))

describe('resolveProviderAvatarResolution', () => {
  it('resolves the seeded ModelRush preset to the bundled icon', () => {
    expect(resolveProviderAvatarResolution({ id: 'modelrush', presetProviderId: 'modelrush' })).toEqual({
      kind: 'bundled',
      iconId: 'modelrush'
    })
  })

  it('prefers the row own icon for registry-owned alias rows (zai keeps z-ai, not zhipu)', () => {
    expect(resolveProviderAvatarResolution({ id: 'zai', presetProviderId: 'zhipu' })).toEqual({
      kind: 'bundled',
      iconId: 'zai'
    })
  })

  it('preserves the saved logo for an unlinked colliding custom row', () => {
    expect(
      resolveProviderAvatarResolution({
        id: 'modelrush',
        logoSrc: 'file://uploaded-logo.png'
      })
    ).toEqual({ kind: 'custom', logo: 'file://uploaded-logo.png' })

    expect(
      resolveProviderAvatarResolution({
        id: 'modelrush',
        logo: 'icon:openai'
      })
    ).toEqual({ kind: 'custom', logo: 'icon:openai' })
  })

  it('never resolves the bundled icon via the raw id for unlinked rows without a logo', () => {
    expect(resolveProviderAvatarResolution({ id: 'modelrush' })).toEqual({
      kind: 'fallback-custom',
      sentinelId: 'custom:modelrush'
    })
  })

  it('resolves derived preset instances via the persisted preset id', () => {
    expect(resolveProviderAvatarResolution({ id: 'my-rush', presetProviderId: 'modelrush' })).toEqual({
      kind: 'bundled',
      iconId: 'modelrush'
    })
  })
})

describe('ProviderAvatar rendering', () => {
  it('passes the saved logo to the primitive for an unlinked colliding custom row', () => {
    render(
      <ProviderAvatar provider={{ id: 'modelrush', name: 'My Rush', logoSrc: 'file://uploaded-logo.png' } as any} />
    )

    const primitive = screen.getByTestId('provider-avatar-primitive')
    expect(primitive).toHaveAttribute('data-logo', 'file://uploaded-logo.png')
    expect(primitive).toHaveAttribute('data-provider-id', 'modelrush')
  })

  it('renders initials (sentinel id, no logo) for an unlinked colliding custom row without a saved logo', () => {
    render(<ProviderAvatar provider={{ id: 'modelrush', name: 'My Rush' } as any} />)

    const primitive = screen.getByTestId('provider-avatar-primitive')
    expect(primitive).toHaveAttribute('data-logo', '')
    expect(primitive).toHaveAttribute('data-provider-id', 'custom:modelrush')
  })

  it('resolves the bundled preset icon for a derived instance via its persisted preset id', () => {
    render(<ProviderAvatar provider={{ id: 'my-rush', name: 'My Rush', presetProviderId: 'modelrush' } as any} />)

    expect(screen.getByTestId('provider-avatar-primitive')).toHaveAttribute('data-provider-id', 'modelrush')
  })

  it('resolves the bundled preset icon for the seeded preset row', () => {
    render(<ProviderAvatar provider={{ id: 'modelrush', name: 'ModelRush', presetProviderId: 'modelrush' } as any} />)

    expect(screen.getByTestId('provider-avatar-primitive')).toHaveAttribute('data-provider-id', 'modelrush')
  })
})
