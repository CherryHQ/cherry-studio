import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { describe, expect, it, vi } from 'vitest'

import enUS from '@renderer/i18n/locales/en-us.json'

import { DeviceDownloadStep } from '../DeviceDownloadStep'

const request = vi.hoisted(() => vi.fn())
vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))
vi.mock('@renderer/hooks/useAppEdition', () => ({ useAppEdition: () => 'global' }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: keyof typeof enUS) => enUS[key] }) }))

describe('DeviceDownloadStep', () => {
  // #29439: at 200% zoom a non-shrinking, single-line button starts outside the scrollable viewport.
  it('allows the right-aligned pairing action to wrap within the available width', () => {
    render(<DeviceDownloadStep onContinue={vi.fn()} />)
    const button = screen.getByRole('button', { name: 'Already installed, pair device' })
    expect(button).toHaveClass('whitespace-normal', 'max-w-full', 'shrink')
    expect(button).not.toHaveClass('whitespace-nowrap')
    expect(button).not.toHaveClass('shrink-0')
    expect(button.parentElement).toHaveClass('justify-end-safe')
  })

  // Fixed tab and QR widths also exceeded the 152px available inside the download step.
  it('lets the tabs, download actions and square QR code fit a narrow column', () => {
    render(<DeviceDownloadStep onContinue={vi.fn()} />)
    for (const [name, width] of [
      ['iOS', 76],
      ['Android', 92]
    ] as const) {
      const tab = screen.getByRole('tab', { name })
      expect(tab).not.toHaveClass(`min-w-[${width}px]`)
      expect(tab).toHaveClass('min-w-0', `@xs:min-w-[${width}px]`)
    }
    for (const name of ['Open App Store', 'Copy install link']) {
      expect(screen.getByRole('button', { name })).toHaveClass('whitespace-normal', 'max-w-full', 'shrink')
    }
    expect(screen.getByTitle('iOS · App Store').closest('svg')?.parentElement?.parentElement).toHaveClass(
      'aspect-square',
      'w-[min(200px,calc(100cqh-8px))]',
      'max-w-full'
    )
  })

  it('allows the Android loading and retry content to grow beyond a short QR square', async () => {
    const user = userEvent.setup()
    const pending = Promise.withResolvers<string>()
    request.mockReturnValueOnce(pending.promise)
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <DeviceDownloadStep onContinue={vi.fn()} />
      </SWRConfig>
    )
    await user.click(screen.getByRole('tab', { name: 'Android' }))
    const white = screen.getByRole('status').parentElement
    const card = white?.parentElement
    expect(card).not.toHaveClass('items-center')
    expect(white).toHaveClass('w-full')
    expect(white).not.toHaveClass('size-full')
    expect(card).not.toHaveClass('aspect-square')
    pending.reject(new Error('Offline'))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(card).toContainElement(screen.getByRole('button', { name: 'Retry' }))
    expect(card).not.toHaveClass('aspect-square')
  })

  it('opens the store, copies the selected Android link and continues to pairing', async () => {
    const user = userEvent.setup()
    const onContinue = vi.fn()
    const apk = 'https://example.com/cherry.apk'
    request.mockResolvedValue(apk)
    render(<DeviceDownloadStep onContinue={onContinue} />)
    await user.click(screen.getByRole('button', { name: 'Open App Store' }))
    expect(request).toHaveBeenCalledWith(
      'system.shell.open_external_website',
      'https://apps.apple.com/app/id6809783714'
    )
    await user.click(screen.getByRole('tab', { name: 'Android' }))
    expect(await screen.findByTitle('Android download')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Copy install link' }))
    expect(await navigator.clipboard.readText()).toBe(apk)
    await user.click(screen.getByRole('button', { name: 'Already installed, pair device' }))
    expect(onContinue).toHaveBeenCalledOnce()
  })
})
