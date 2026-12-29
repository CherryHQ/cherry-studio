// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'

import { GitHubSettingsCard } from '../GitHubSettingsCard'

const client = { auth: { status: vi.fn() } }

vi.mock('@cherrystudio/plugin-sdk/ui', () => ({
  useWindow: () => null,
  usePluginRpcClient: () => client,
  usePluginTranslation: () => ({ t: (key: string) => key })
}))

function expectDocsLink() {
  const link = screen.getByRole('link', { name: 'setup.open_docs' })
  expect(link).toHaveAttribute('href', 'https://cli.github.com/')
  expect(link).toHaveAttribute('target', '_blank')
  expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  expect(link).not.toHaveAttribute('disabled')
  expect(link).not.toHaveAttribute('aria-disabled', 'true')
  return link
}

describe('GitHubSettingsCard', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    client.auth.status.mockReset()
  })

  it('keeps CLI docs accessible without a window API while disabled and skips live checks', async () => {
    const user = userEvent.setup()
    render(<GitHubSettingsCard pluginId="builtin.github" enabled={false} />)
    expect(screen.getByText('settings.status.disabled_badge')).toBeVisible()
    expect(screen.getByText('settings.status.enable_hint')).toBeVisible()
    const recheck = screen.getByRole('button', { name: 'common.recheck' })
    expect(recheck).toBeDisabled()
    await user.click(recheck)
    expect(client.auth.status).not.toHaveBeenCalled()

    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    await user.hover(expectDocsLink())
    expect(await screen.findByRole('tooltip')).toHaveTextContent('setup.open_docs')
  })

  it.each([
    { state: 'connected', installed: true, authenticated: true },
    { state: 'unauthenticated', installed: true, authenticated: false },
    { state: 'missing', installed: false, authenticated: false }
  ])('offers docs and allows rechecking after loading ($state)', async ({ state, installed, authenticated }) => {
    const user = userEvent.setup()
    client.auth.status.mockResolvedValue({
      installed,
      authenticated,
      host: 'github.com',
      username: authenticated ? 'octocat' : null,
      binaryPath: installed ? '/usr/bin/gh' : null,
      version: installed ? '2.70.0' : null
    })
    render(<GitHubSettingsCard pluginId="builtin.github" enabled />)
    const recheck = screen.getByRole('button', { name: 'common.recheck' })
    expect(recheck).toBeDisabled()
    expect(await screen.findByText(`settings.status.${state}`)).toBeVisible()
    expect(recheck).toBeEnabled()
    await user.click(recheck)
    expect(client.auth.status).toHaveBeenLastCalledWith({ force: true })
    expectDocsLink()
  })

  it('keeps docs available when the status request reports a disabled plugin', async () => {
    client.auth.status.mockRejectedValue({ code: PluginErrorCode.UNAVAILABLE })
    render(<GitHubSettingsCard pluginId="builtin.github" enabled />)
    expect(await screen.findByText('settings.status.enable_hint')).toBeVisible()
    expect(screen.getByText('settings.status.disabled_badge')).toBeVisible()
    expectDocsLink()
  })
})
