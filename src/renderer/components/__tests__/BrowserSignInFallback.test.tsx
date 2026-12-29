import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'

import { BrowserSignInFallback } from '../BrowserSignInFallback'

beforeAll(async () => {
  await i18n.changeLanguage('en-us')
})

function renderFallback(overrides: Partial<Parameters<typeof BrowserSignInFallback>[0]> = {}) {
  const onCopyLink = vi.fn<() => Promise<'copied' | 'inactive'>>().mockResolvedValue('copied')
  const onReopenBrowser = vi.fn<() => Promise<'opened' | 'failed' | 'inactive'>>().mockResolvedValue('opened')
  render(
    <BrowserSignInFallback
      openFailed={false}
      onCopyLink={onCopyLink}
      onReopenBrowser={onReopenBrowser}
      {...overrides}
    />
  )
  return { onCopyLink, onReopenBrowser }
}

describe('BrowserSignInFallback', () => {
  it('keeps the way out reachable while a sign-in is waiting and opens it on request', async () => {
    const user = userEvent.setup()
    renderFallback()

    const toggle = screen.getByRole('button', { name: "Browser didn't open?" })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: 'Copy sign-in link' })).not.toBeInTheDocument()

    await user.click(toggle)

    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Copy sign-in link' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reopen browser' })).toBeInTheDocument()
  })

  it('copies the sign-in link and confirms it', async () => {
    const user = userEvent.setup()
    const { onCopyLink } = renderFallback()
    await user.click(screen.getByRole('button', { name: "Browser didn't open?" }))

    await user.click(screen.getByRole('button', { name: 'Copy sign-in link' }))

    expect(onCopyLink).toHaveBeenCalledOnce()
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('asks for the browser to be opened again', async () => {
    const user = userEvent.setup()
    const { onReopenBrowser } = renderFallback()
    await user.click(screen.getByRole('button', { name: "Browser didn't open?" }))

    await user.click(screen.getByRole('button', { name: 'Reopen browser' }))

    expect(onReopenBrowser).toHaveBeenCalledOnce()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('says why the browser is missing and offers both ways out without being asked', () => {
    renderFallback({ openFailed: true })

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent("Couldn't open the browser")
    expect(alert).toHaveTextContent('Your system may not have a default browser set.')
    expect(screen.getByRole('button', { name: 'Copy sign-in link' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reopen browser' })).toBeInTheDocument()
  })

  it('tells the user to sign in again when the sign-in is already over', async () => {
    const user = userEvent.setup()
    renderFallback({
      openFailed: true,
      onCopyLink: vi.fn<() => Promise<'copied' | 'inactive'>>().mockResolvedValue('inactive')
    })

    await user.click(screen.getByRole('button', { name: 'Copy sign-in link' }))

    expect(toast.error).toHaveBeenCalledWith('This sign-in has ended. Please sign in again.')
    expect(screen.queryByRole('button', { name: 'Copied' })).not.toBeInTheDocument()
  })
})
