import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import i18next from 'i18next'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { ResourceCreateWizard } from '../../ResourceCreateWizard'

vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())
vi.mock('@renderer/components/cherryCloud/CherryCloudModelSelector', () => ({ CherryCloudModelSelector: () => null }))

beforeAll(async () => {
  HTMLElement.prototype.scrollIntoView ??= () => {}
  await i18next.changeLanguage('en-US')
})

afterEach(cleanup)

it('offers the three desktop run modes on the agent auto-create entry with Pi Durable selected', async () => {
  render(<ResourceCreateWizard kind="agent" open onOpenChange={vi.fn()} onSubmit={vi.fn()} />)

  const runtime = screen.getByRole('combobox', { name: 'Run mode' })
  expect(runtime).toHaveTextContent('Pi Durable')

  fireEvent.keyDown(runtime, { key: 'ArrowDown' })

  const list = within(await screen.findByRole('listbox'))
  expect(list.getAllByRole('option')).toHaveLength(3)
  for (const label of ['Claude', 'Pi', 'Pi Durable']) {
    expect(list.getByText(label)).toBeVisible()
  }

  fireEvent.click(list.getByRole('option', { name: /^Claude/ }))
  expect(runtime).toHaveTextContent('Claude')
})

it('omits the run mode field for assistants', () => {
  render(<ResourceCreateWizard kind="assistant" open onOpenChange={vi.fn()} onSubmit={vi.fn()} />)

  expect(screen.getByRole('button', { name: 'Auto create' })).toBeVisible()
  expect(screen.queryByRole('combobox', { name: 'Run mode' })).not.toBeInTheDocument()
})
