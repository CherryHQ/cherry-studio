import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { SWRConfig } from 'swr'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'

import { FeishuApplicationPicker } from '../FeishuApplicationPicker'

const request = vi.fn()
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: (...args: unknown[]) => request(...args) } }))
vi.mock('@cherrystudio/ui', async () => ({
  ...(await import('@cherrystudio/ui/components/primitives/button')),
  ...(await import('@cherrystudio/ui/components/primitives/input')),
  ...(await import('@cherrystudio/ui/components/primitives/label')),
  ...(await import('@cherrystudio/ui/components/primitives/select'))
}))

const application = {
  id: 'saved-app',
  kind: 'application',
  connector: 'feishu',
  domain: 'feishu',
  status: 'available',
  label: 'Connected application',
  appId: 'cli_saved'
}
const replacement = { ...application, id: 'replacement-app', label: 'Replacement', appId: 'cli_replacement' }

function renderPicker() {
  const onChange = vi.fn()
  function BoundPicker() {
    const [value, setValue] = useState<string | null>(application.id)
    return (
      <FeishuApplicationPicker
        value={value}
        onChange={(id) => {
          onChange(id)
          setValue(id)
        }}
      />
    )
  }
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <BoundPicker />
    </SWRConfig>
  )
  return onChange
}

describe('FeishuApplicationPicker', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en-US')
  })
  beforeEach(() => {
    request.mockReset()
    request.mockImplementation(async (route: string) => {
      if (route === 'credential.list') return [application, replacement]
      return undefined
    })
  })

  it('preserves a bound application when manual entry is opened and abandoned', async () => {
    const user = userEvent.setup()
    const onChange = renderPicker()
    expect(await screen.findByRole('combobox', { name: 'Application' })).toHaveTextContent(application.label)

    await user.click(screen.getByRole('button', { name: i18n.t('credentials.feishu.manual') }))
    await user.type(screen.getByLabelText('App Secret'), 'discarded-secret')
    await user.click(screen.getByRole('button', { name: 'Back' }))

    expect(screen.getByRole('combobox', { name: 'Application' })).toHaveTextContent(application.label)
    expect(onChange).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: i18n.t('credentials.feishu.manual') }))
    expect(screen.getByLabelText('App Secret')).toHaveValue('')
  })

  it('keeps the binding on failed saves and replaces it only after a successful retry', async () => {
    const user = userEvent.setup()
    const onChange = renderPicker()
    await screen.findByText(application.label)
    await user.click(screen.getByRole('button', { name: i18n.t('credentials.feishu.manual') }))
    await user.type(screen.getByLabelText('App ID'), replacement.appId)
    await user.type(screen.getByLabelText('App Secret'), 'replacement-secret')
    request.mockRejectedValueOnce(new Error('Unavailable'))
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('common.save_failed'))
    expect(screen.getByLabelText('App Secret')).toHaveValue('replacement-secret')
    expect(onChange).not.toHaveBeenCalled()

    let finishSave!: (value: typeof replacement) => void
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSave = resolve
        })
    )
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled()
    expect(onChange).not.toHaveBeenCalled()
    await act(async () => finishSave(replacement))

    expect(screen.getByRole('combobox', { name: 'Application' })).toHaveTextContent(replacement.label)
    expect(screen.queryByLabelText('App Secret')).not.toBeInTheDocument()
    expect(onChange.mock.calls).toEqual([[replacement.id]])
  })
})
