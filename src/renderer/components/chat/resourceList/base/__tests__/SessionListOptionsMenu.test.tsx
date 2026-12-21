import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import type { AgentSessionSidebarBadgeSlotContribution } from '@cherrystudio/plugin-sdk/ui/agent'
import type * as Ui from '@cherrystudio/ui'
import { preferenceService } from '@data/PreferenceService'
import type { RegisteredExtension } from '@renderer/services/plugins/uiContributions'
import type * as UiPluginRegistry from '@renderer/services/plugins/uiPluginRegistry'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'

import { SessionListOptionsMenu } from '../SessionListOptionsMenu'

const testI18n = i18next.createInstance()

vi.unmock('@data/PreferenceService')
vi.unmock('@data/hooks/usePreference')

const badgeMocks = vi.hoisted(() => ({
  entries: [] as RegisteredExtension<AgentSessionSidebarBadgeSlotContribution>[]
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await vi.importActual<typeof Ui>('@cherrystudio/ui')
  return {
    ...(await importOriginal()),
    DropdownMenu: actual.DropdownMenu,
    DropdownMenuCheckboxItem: actual.DropdownMenuCheckboxItem,
    DropdownMenuContent: actual.DropdownMenuContent,
    DropdownMenuItem: actual.DropdownMenuItem,
    DropdownMenuPortal: actual.DropdownMenuPortal,
    DropdownMenuRadioGroup: actual.DropdownMenuRadioGroup,
    DropdownMenuRadioItem: actual.DropdownMenuRadioItem,
    DropdownMenuSeparator: actual.DropdownMenuSeparator,
    DropdownMenuSub: actual.DropdownMenuSub,
    DropdownMenuSubContent: actual.DropdownMenuSubContent,
    DropdownMenuSubTrigger: actual.DropdownMenuSubTrigger,
    DropdownMenuTrigger: actual.DropdownMenuTrigger
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: testI18n,
    t: (key: string) => key
  })
}))

vi.mock('@renderer/components/plugins/AgentSessionSidebarBadgeSlots', () => ({
  useAgentSessionSidebarBadgeContributions: () => badgeMocks.entries
}))

vi.mock('@renderer/services/plugins/uiPluginRegistry', async (importOriginal) => {
  const actual = await importOriginal<typeof UiPluginRegistry>()
  return {
    ...actual,
    usePluginsI18nVersion: (pluginIds: readonly (string | undefined)[]) =>
      actual.usePluginsI18nVersion(pluginIds, testI18n)
  }
})

describe('SessionListOptionsMenu', () => {
  const set = vi.fn(async () => {})
  afterEach(() => {
    vi.unstubAllGlobals()
    preferenceService.clearCache()
  })
  beforeEach(async () => {
    vi.stubGlobal('api', { preference: { get: getDefaultValue, set: set.mockReset() } })
    await preferenceService.get('agent.session.show')
    await preferenceService.get('agent.session.sort')
    badgeMocks.entries = [
      {
        pluginId: 'builtin.test-badge',
        contribution: {
          id: 'status',
          labelKey: 'sidebar.badge.label',
          defaultVisible: false,
          component: () => null
        }
      }
    ]
    await testI18n.init({
      lng: 'en-US',
      fallbackLng: 'en-US',
      resources: { 'en-US': { translation: {} } }
    })
  })

  it('preserves all rapid Show toggles while earlier preference writes remain queued', async () => {
    const user = userEvent.setup()
    const first = Promise.withResolvers<void>()
    set.mockReturnValueOnce(first.promise)

    render(<SessionListOptionsMenu mode="time" onChange={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'chat.list.options' }))
    await user.click(screen.getByRole('menuitem', { name: /^agent\.session\.show\.title/ }))
    await user.keyboard('{ArrowRight}')

    expect(await screen.findByRole('menuitemcheckbox', { name: /agent\.session\.show\.agent_avatar/ })).toHaveAttribute(
      'aria-checked',
      'true'
    )

    for (const field of ['time', 'project', 'model']) {
      await user.keyboard('{ArrowDown}{Enter}')
      expect(screen.getByRole('menuitemcheckbox', { name: new RegExp('agent.session.show.' + field) })).toHaveAttribute(
        'aria-checked',
        'true'
      )
    }
    expect(set).toHaveBeenCalledTimes(1)
    await act(async () => {
      first.resolve()
    })
    expect(set).toHaveBeenCalledTimes(2)
    expect(set).toHaveBeenLastCalledWith('agent.session.show', {
      agentAvatar: true,
      time: true,
      project: true,
      model: true,
      slots: {}
    })
  })

  it('re-translates plugin toggle labels when deferred plugin locale bundles load', async () => {
    const user = userEvent.setup()
    render(<SessionListOptionsMenu mode="time" onChange={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'chat.list.options' }))
    await user.click(screen.getByRole('menuitem', { name: /^agent\.session\.show\.title/ }))
    await user.keyboard('{ArrowRight}')

    expect(await screen.findByRole('menuitemcheckbox', { name: 'status' })).toBeInTheDocument()

    act(() => {
      testI18n.addResourceBundle(
        'en-US',
        getPluginI18nNamespace('builtin.test-badge'),
        { sidebar: { badge: { label: 'Live Status' } } },
        true,
        true
      )
    })

    await waitFor(() => expect(screen.getByRole('menuitemcheckbox', { name: 'Live Status' })).toBeInTheDocument())
  })
})
