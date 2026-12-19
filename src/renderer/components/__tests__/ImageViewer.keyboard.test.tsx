import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { t } from 'i18next'
import { expect, it, vi } from 'vitest'

import ImageViewer from '../ImageViewer'

vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal())

it.each([
  { key: '{Enter}', alt: 'Example chart' },
  { key: ' ', alt: undefined }
])('opens the preview with $key and restores focus on close', async ({ key, alt }) => {
  const user = userEvent.setup()
  // Artboard suppresses pointer clicks after a drag until the next pointer-down.
  render(<ImageViewer alt={alt} src="https://example.com/chart.png" onClick={(event) => event.preventDefault()} />)

  const trigger = screen.getByRole('button', { name: alt ?? t('preview.label') })
  await user.tab()
  expect(trigger).toHaveFocus()
  await user.keyboard(key)
  expect(await screen.findByRole('dialog')).toBeInTheDocument()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
})

it('respects caller cancellation of keyboard and pointer activation', async () => {
  const user = userEvent.setup()
  render(
    <ImageViewer
      alt="Example chart"
      src="https://example.com/chart.png"
      onKeyDown={(event) => event.preventDefault()}
      onClick={(event) => event.preventDefault()}
    />
  )

  const trigger = screen.getByRole('button', { name: 'Example chart' })
  trigger.focus()
  await user.keyboard('{Enter}')
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  await user.click(trigger)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it.each([
  { shortcut: 'Shift+F10', keys: '{Shift>}{F10}{/Shift}' },
  { shortcut: 'ContextMenu', keys: '{ContextMenu}' }
])('opens the image actions with $shortcut and copies the source with the keyboard', async ({ keys }) => {
  const user = userEvent.setup()
  const source = 'https://example.com/chart.png'
  using copyText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
  render(<ImageViewer alt="Example chart" src={source} />)

  const trigger = screen.getByRole('button', { name: 'Example chart' })
  await user.tab()
  expect(trigger).toHaveFocus()
  await user.keyboard(keys)
  const copySource = await screen.findByRole('menuitem', { name: t('preview.copy.src') })
  await user.keyboard('{End}')
  expect(copySource).toHaveFocus()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(copyText).toHaveBeenCalledExactlyOnceWith(source))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  await waitFor(() => expect(trigger).toHaveFocus())
})
