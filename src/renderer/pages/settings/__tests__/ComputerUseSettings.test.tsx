import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import type * as AppErrorDetailService from '@renderer/services/AppErrorDetailService'

import { ComputerUseSettings } from '../ComputerUseSettings'

vi.unmock('@cherrystudio/ui')
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))
const { openErrorDetail } = vi.hoisted(() => ({ openErrorDetail: vi.fn().mockResolvedValue('opened') }))
vi.mock('@renderer/services/AppErrorDetailService', async (importOriginal) => ({
  ...(await importOriginal<typeof AppErrorDetailService>()),
  appErrorDetailService: { openAppErrorDetail: openErrorDetail }
}))
const platform = vi.hoisted(() => ({ current: 'linux' }))
vi.mock('@renderer/utils/platform', () => ({
  get isMac() {
    return platform.current === 'darwin'
  },
  get isLinux() {
    return platform.current === 'linux'
  }
}))

function showSettings() {
  return render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <ComputerUseSettings />
    </SWRConfig>
  )
}

beforeEach(async () => {
  vi.clearAllMocks()
  platform.current = 'linux'
  MockUsePreferenceUtils.resetMocks()
  MockUsePreferenceUtils.setPreferenceValue('app.computer_use.approved_apps', [])
  MockUsePreferenceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', true)
  await i18n.changeLanguage('en-us')
})
afterEach(cleanup)

describe('Computer Use permission settings', () => {
  it('defaults to enabled and lets the user explicitly disable desktop control', async () => {
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockResolvedValue({ permissions: [] })
    showSettings()
    const toggle = screen.getByRole('switch', { name: 'Allow agents to control desktop applications' })
    expect(toggle).toBeChecked()
    expect(
      vi.mocked(ipcApi.request).mock.calls.every(([route]) => route === 'computer_use.get_permission_status')
    ).toBe(true)
    await waitFor(() => expect(toggle).toBeEnabled())
    await user.click(toggle)
    expect(toggle).not.toBeChecked()
    expect(MockUsePreferenceUtils.getPreferenceValue('app.computer_use.agent_control.enabled')).toBe(false)
  })
  it('keeps the global input choice visible and only lets it change while desktop control is on', async () => {
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockResolvedValue({ permissions: [] })
    MockUsePreferenceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', false)
    showSettings()
    const control = screen.getByRole('switch', { name: 'Allow agents to control desktop applications' })
    const globalInput = screen.getByRole('switch', { name: 'Global input' })
    expect(globalInput).toBeDisabled()
    await user.click(control)
    await waitFor(() => expect(globalInput).toBeEnabled())
    expect(globalInput).not.toBeChecked()
    await user.click(globalInput)
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.computer_use.agent_control.global_input')).toBe(true)
    )
    await waitFor(() => expect(control).toBeEnabled())
    await user.click(control)
    await waitFor(() => expect(globalInput).toBeDisabled())
    expect(globalInput).toBeChecked()
  })
  it.each(['win32', 'darwin'])('hides the Linux global input setting on %s', (current) => {
    platform.current = current
    vi.mocked(ipcApi.request).mockResolvedValue({ permissions: [] })
    showSettings()
    expect(screen.getByRole('switch', { name: 'Allow agents to control desktop applications' })).toBeChecked()
    expect(screen.queryByRole('switch', { name: 'Global input' })).not.toBeInTheDocument()
  })
  it.each([true, false])('distinguishes unavailable macOS labels with desktop control enabled=%s', async (enabled) => {
    platform.current = 'darwin'
    MockUsePreferenceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', enabled)
    MockUsePreferenceUtils.setPreferenceValue('app.computer_use.agent_control.pointer_activity', false)
    MockUsePreferenceUtils.setPreferenceValue('app.computer_use.agent_control.locked_use', false)
    vi.mocked(ipcApi.request).mockResolvedValue({
      permissions: [],
      features: { pointerActivity: true, lockedUse: false }
    })
    showSettings()
    await screen.findByRole('switch', { name: 'Monitor pointer activity' })

    // The title supplies the label color. Tertiary text on the dark settings surface gave only 3.80:1.
    function expectLabel(name: string, disabled: boolean) {
      const title = screen.getByText(name).parentElement
      expect(title).toHaveClass(disabled ? 'text-muted-foreground' : 'text-foreground')
      expect(title).not.toHaveClass(disabled ? 'text-foreground' : 'text-muted-foreground')
      expect(title).not.toHaveClass('text-foreground-tertiary')
    }
    expectLabel('Allow agents to control desktop applications', false)
    expectLabel('Monitor pointer activity', !enabled)
    expectLabel('Locked Use', true)
  })

  it.each(['light', 'dark'])('keeps disabled labels readable and distinct on the %s opaque surface', (theme) => {
    const styles = join(import.meta.dirname, '../../../../../packages/ui/src/styles')
    const css = ['shadcn.css', 'tokens/colors/primitive.css', 'tokens/colors/providers.css']
      .map((file) => readFileSync(join(styles, file), 'utf8'))
      .join('\n')
    const tokens = new Map<string, string>()
    for (const [, selector, body] of css.matchAll(/(:root|\.dark)\s*\{([^}]*)\}/g)) {
      if (selector === '.dark' && theme === 'light') continue
      for (const [, name, value] of body.matchAll(/(--[\w-]+):\s*([^;]+);/g)) tokens.set(name, value)
    }
    function luminance(name: string): number {
      const value = tokens.get(name) ?? ''
      const alias = value.match(/^var\((--[\w-]+)\)$/)
      if (alias) return luminance(alias[1])
      // Neutral OKLCH has Y = L³. The opaque shell under the background uses the same color.
      const neutral = value.match(/^oklch\(([\d.]+) 0 0(?: \/ [\d.]+)?\)$/)
      if (!neutral) throw new Error(`Expected neutral OKLCH for ${name}, got ${value}`)
      return Number(neutral[1]) ** 3
    }
    const background = luminance('--background')
    const enabled = luminance('--foreground')
    const disabled = luminance('--muted-foreground')
    expect(disabled).not.toBe(enabled)
    for (const text of [enabled, disabled]) {
      expect((Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05)).toBeGreaterThanOrEqual(4.5)
    }
  })

  it.each([true, false])(
    'allows opting out after macOS support is lost with desktop control enabled=%s',
    async (enabled) => {
      MockUsePreferenceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', enabled)
      platform.current = 'darwin'
      MockUsePreferenceUtils.setPreferenceValue('app.computer_use.agent_control.pointer_activity', true)
      MockUsePreferenceUtils.setPreferenceValue('app.computer_use.agent_control.locked_use', false)
      vi.mocked(ipcApi.request).mockResolvedValue({
        permissions: [],
        features: { pointerActivity: false, lockedUse: false }
      })
      showSettings()
      const pointer = await screen.findByRole('switch', { name: 'Monitor pointer activity' })
      expect(pointer).toBeChecked()
      await userEvent.click(pointer)
      await waitFor(() => expect(pointer).toBeDisabled())
      expect(MockUsePreferenceUtils.getPreferenceValue('app.computer_use.agent_control.pointer_activity')).toBe(false)
      expect(screen.getByRole('switch', { name: 'Locked Use' })).toBeDisabled()
    }
  )
  it('revokes only the selected saved app through the main-process authority', async () => {
    MockUsePreferenceUtils.setPreferenceValue('app.computer_use.approved_apps', [
      'com.example.editor',
      'com.example.mail'
    ])
    vi.mocked(ipcApi.request).mockImplementation(async (route, input) => {
      if (route === 'computer_use.revoke_approval') {
        const { identity } = input as { identity: string }
        const current = MockUsePreferenceUtils.getPreferenceValue('app.computer_use.approved_apps') as string[]
        MockUsePreferenceUtils.setPreferenceValue(
          'app.computer_use.approved_apps',
          current.filter((app) => app !== identity)
        )
        return undefined
      }
      return { permissions: [] }
    })
    showSettings()
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0])
    await waitFor(() => expect(screen.queryByText('com.example.editor')).not.toBeInTheDocument())
    expect(screen.getByText('com.example.mail')).toBeVisible()
    expect(screen.queryByText(i18n.t('settings.computerUse.controlError'))).not.toBeInTheDocument()
  })

  it('keeps the cause of a failed approval revocation in its details', async () => {
    MockUsePreferenceUtils.setPreferenceValue('app.computer_use.approved_apps', ['com.example.editor'])
    vi.mocked(ipcApi.request).mockImplementation(async (route) => {
      if (route === 'computer_use.revoke_approval') throw new Error('approval store locked')
      return { permissions: [] }
    })
    showSettings()
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText(i18n.t('settings.computerUse.controlError'))).toBeVisible()

    await userEvent.click(screen.getByRole('button', { name: i18n.t('common.detail') }))
    await waitFor(() => expect(openErrorDetail).toHaveBeenCalledTimes(1))
    expect(openErrorDetail.mock.calls[0][0].context.message).toBe('approval store locked')
  })

  it('requests only on a click, keeps an unconfirmed result, and refreshes after returning from settings', async () => {
    const user = userEvent.setup()
    let granted = false
    vi.mocked(ipcApi.request).mockImplementation(async () => ({
      permissions: [
        {
          id: 'accessibility',
          label: 'Accessibility',
          status: granted ? 'granted' : 'unknown',
          interaction: granted ? 'none' : 'systemSettings'
        }
      ]
    }))
    showSettings()
    const grant = await screen.findByRole('button', { name: 'Manage Accessibility permission' })
    expect(screen.getByText('Not confirmed')).toBeInTheDocument()
    expect(ipcApi.request).not.toHaveBeenCalledWith('computer_use.request_permissions', expect.anything())
    await user.click(grant)
    expect(ipcApi.request).toHaveBeenCalledWith('computer_use.request_permissions', { ids: ['accessibility'] })
    await waitFor(() => expect(grant).toBeEnabled())
    expect(screen.getByText('Not confirmed')).toBeInTheDocument()
    granted = true
    fireEvent.focus(window)
    expect(await screen.findByText('Granted')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Manage Accessibility permission' })).not.toBeInTheDocument()
  })

  it('shows a query failure and allows an explicit permission recheck to recover', async () => {
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockRejectedValueOnce(new Error('runtime missing')).mockResolvedValue({ permissions: [] })
    showSettings()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check or request helper permissions')
    await user.click(screen.getByRole('button', { name: 'Recheck permissions' }))
    expect(await screen.findByText(/This runtime has no system permission request flow/)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('Granted')).not.toBeInTheDocument()
  })

  it('surfaces a failed request without retrying the system interaction', async () => {
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockImplementation(async (route) => {
      if (route === 'computer_use.request_permissions') throw new Error('cancelled')
      return {
        permissions: [
          { id: 'screenRecording', label: 'Screen Recording', status: 'unknown', interaction: 'systemSettings' }
        ]
      }
    })
    showSettings()
    await user.click(await screen.findByRole('button', { name: 'Manage Screen Recording permission' }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    fireEvent.focus(window)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Recheck permissions' })).toBeEnabled())
    expect(
      vi.mocked(ipcApi.request).mock.calls.filter(([route]) => route === 'computer_use.request_permissions')
    ).toHaveLength(1)
    expect(screen.getByText('Not confirmed')).toBeInTheDocument()
  })
})
