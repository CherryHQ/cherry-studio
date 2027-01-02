import { versionControlPlugin, versionControlPublication } from '@test-helpers/renderer/versionControl'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { Activity } from 'react'
import type * as ReactI18next from 'react-i18next'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import type * as Ui from '@cherrystudio/ui'
import enUS from '@renderer/i18n/locales/en-us.json'
import zhCN from '@renderer/i18n/locales/zh-cn.json'
import { ipcApi } from '@renderer/ipc'
import type { RegisteredExtension } from '@renderer/services/plugins/uiContributions'
import * as PluginRegistry from '@renderer/services/plugins/uiPluginRegistry'
import {
  agentSessionSidebarBadgeSlot,
  type AgentSessionSidebarBadgeSlotContribution
} from '@renderer/utils/agentPluginSlots'
import { defineUiPlugin, getPluginI18nNamespace } from '@renderer/utils/pluginUi'
import { DEFAULT_AGENT_SESSION_SHOW_CONFIG } from '@shared/data/types/conversationList'

import { SessionListOptionsMenu } from '../SessionListOptionsMenu'

const testI18n = i18next.createInstance()

const prefMocks = vi.hoisted(() => ({
  showValue: {
    agentAvatar: true,
    time: false,
    project: false,
    model: false,
    slots: {}
  } as Record<string, unknown>,
  setShowConfig: vi.fn<(next: unknown) => Promise<void>>()
}))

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

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactI18next>()
  return { ...actual, useTranslation: () => actual.useTranslation(undefined, { i18n: testI18n }) }
})

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: (key: string) => {
    if (key === 'agent.session.show') {
      return [prefMocks.showValue, prefMocks.setShowConfig] as const
    }
    return [{ by: 'lastActivityAt', direction: 'desc' }, vi.fn()] as const
  }
}))

vi.mock('@renderer/components/plugins/AgentSessionSidebarBadgeSlots', () => ({
  useAgentSessionSidebarBadgeContributions: () => badgeMocks.entries
}))

vi.mock('@renderer/services/plugins/uiPluginRegistry', async (importOriginal) => {
  const actual = await importOriginal<typeof PluginRegistry>()
  return {
    ...actual,
    usePluginsI18nVersion: (pluginIds: readonly (string | undefined)[]) =>
      actual.usePluginsI18nVersion(pluginIds, testI18n)
  }
})

describe('SessionListOptionsMenu', () => {
  beforeEach(async () => {
    prefMocks.showValue = { ...DEFAULT_AGENT_SESSION_SHOW_CONFIG, slots: {} }
    prefMocks.setShowConfig.mockReset()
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

  it('keeps grouping on the agent rail and session controls in the right panel', async () => {
    const user = userEvent.setup()
    testI18n.addResourceBundle('en-US', 'translation', enUS)
    const rail = render(<SessionListOptionsMenu placement="agent-rail" mode="agent" onChange={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'List options' }))
    expect(screen.getByRole('menuitem', { name: /^Group by/ })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /^(Sort by|Filters|Session display)/ })).not.toBeInTheDocument()
    rail.unmount()

    render(<SessionListOptionsMenu placement="right-panel" mode="time" hasAgentFilter />)
    await user.click(screen.getByRole('button', { name: 'List options' }))
    expect(screen.queryByRole('menuitem', { name: /^Group by/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Manage Agents' })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /^Sort by/ })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /^Filters/ })).toBeInTheDocument()
    await user.hover(screen.getByRole('menuitem', { name: /^Session display/ }))
    expect(await screen.findByRole('menuitemcheckbox', { name: 'Time' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitemcheckbox', { name: /Agent avatar/ })).not.toBeInTheDocument()
  })

  it.each(['sidebar', 'agent-rail'] as const)(
    'invokes Manage Agents as the final action in the %s menu',
    async (placement) => {
      const user = userEvent.setup()
      testI18n.addResourceBundle('en-US', 'translation', enUS)
      const onManageAgents = vi.fn()
      render(
        <SessionListOptionsMenu placement={placement} mode="agent" onChange={vi.fn()} onManageAgents={onManageAgents} />
      )

      await user.click(screen.getByRole('button', { name: 'List options' }))
      await user.keyboard('{End}')
      expect(screen.getByRole('menuitem', { name: 'Manage Agents' })).toHaveFocus()
      await user.keyboard('{Enter}')

      expect(onManageAgents).toHaveBeenCalledOnce()
    }
  )

  it('bounds the Filters submenu and enables scrolling so Reset can be reached on short viewports', async () => {
    const user = userEvent.setup()
    testI18n.addResourceBundle('en-US', 'translation', enUS)
    render(<SessionListOptionsMenu mode="time" onChange={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'List options' }))
    await user.hover(screen.getByRole('menuitem', { name: 'Filters' }))
    const submenu = await screen.findByRole('menu', { name: 'Filters' })

    // At high zoom, an unbounded submenu with hidden overflow strands Reset below the window.
    expect(submenu).toHaveClass('max-h-(--radix-dropdown-menu-content-available-height)', 'overflow-y-auto')
  })

  it('keeps Filters within the viewport when neither side of the trigger has room', async () => {
    const user = userEvent.setup()
    testI18n.addResourceBundle('en-US', 'translation', enUS)
    render(<SessionListOptionsMenu mode="time" onChange={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'List options' }))
    await user.hover(screen.getByRole('menuitem', { name: 'Filters' }))
    const submenu = await screen.findByRole('menu', { name: 'Filters' })

    // Side collisions can leave only a sliver visible. Cap the width and translate the overflow back into view.
    expect(submenu).toHaveClass(
      'max-w-dvw',
      'data-[side=left]:translate-x-[max(0px,calc(100%_-_var(--radix-dropdown-menu-content-available-width)))]',
      'data-[side=right]:translate-x-[min(0px,calc(var(--radix-dropdown-menu-content-available-width)_-_100%))]'
    )
  })

  it('preserves all rapid Show toggles while earlier preference writes remain queued', async () => {
    const user = userEvent.setup()
    const resolvers: Array<() => void> = []
    prefMocks.setShowConfig.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve)
        })
    )

    render(<SessionListOptionsMenu mode="time" onChange={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'chat.list.options' }))
    await user.click(screen.getByRole('menuitem', { name: /^agent\.session\.show\.title/ }))
    await user.keyboard('{ArrowRight}')

    expect(await screen.findByRole('menuitemcheckbox', { name: /agent\.session\.show\.agent_avatar/ })).toHaveAttribute(
      'aria-checked',
      'true'
    )

    // Toggle Time, Project, and Model in rapid succession while prefMocks.showValue stays stale.
    await user.keyboard('{ArrowDown}{Enter}')
    await user.keyboard('{ArrowDown}{Enter}')
    await user.keyboard('{ArrowDown}{Enter}')

    expect(prefMocks.setShowConfig).toHaveBeenCalledTimes(3)
    expect(prefMocks.setShowConfig.mock.calls[2][0]).toEqual({
      agentAvatar: true,
      time: true,
      project: true,
      model: true,
      slots: {}
    })

    await act(async () => {
      for (const resolve of resolvers) resolve()
      await Promise.resolve()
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

  it('refreshes the checked Worktree label when its locale finishes loading while Work is hidden', async () => {
    const user = userEvent.setup()
    testI18n.addResourceBundle('en-US', 'translation', enUS)
    testI18n.addResourceBundle('zh-CN', 'translation', zhCN)
    const pending = Promise.withResolvers<void>()
    const registry = new PluginRegistry.UiPluginRegistry()
    const bridge = PluginRegistry.attachPluginI18nBridge(registry, testI18n)
    const { i18n, badge } = versionControlPublication.declaration
    const vcs = defineUiPlugin({
      id: versionControlPlugin.id,
      i18n: {
        loaders: {
          'en-us': async () => ({ default: i18n!['en-us'] }),
          'zh-cn': async () => {
            await pending.promise
            return { default: i18n!['zh-cn'] }
          }
        }
      },
      setup(ctx) {
        const { id, labelKey, order, defaultVisible } = badge!
        ctx.slots.register(agentSessionSidebarBadgeSlot, { id, labelKey, order, defaultVisible, component: () => null })
      }
    })
    const registration = registry.registerPlugin(vcs)
    onTestFinished(() => {
      registration.dispose()
      bridge.dispose()
    })
    badgeMocks.entries = [...registry.getExtensions(agentSessionSidebarBadgeSlot)]
    await waitFor(() => expect(testI18n.hasResourceBundle('en-US', getPluginI18nNamespace(vcs.id))).toBe(true))
    prefMocks.showValue = {
      ...DEFAULT_AGENT_SESSION_SHOW_CONFIG,
      time: true,
      slots: { 'test.version-control:worktree': true }
    }
    const work = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <SessionListOptionsMenu mode="workdir" />
      </Activity>
    )
    const view = render(work('visible'))
    const checkShow = async (options: string, show: RegExp, checked: string[], unchecked: string[]) => {
      await user.click(screen.getByRole('button', { name: options }))
      await user.click(screen.getByRole('menuitem', { name: show }))
      await user.keyboard('{ArrowRight}')
      for (const label of checked) {
        expect(await screen.findByRole('menuitemcheckbox', { name: label })).toHaveAttribute('aria-checked', 'true')
      }
      for (const label of unchecked) {
        expect(screen.getByRole('menuitemcheckbox', { name: new RegExp(label) })).toHaveAttribute(
          'aria-checked',
          'false'
        )
      }
      await user.keyboard('{Escape}{Escape}')
    }
    const checkEnglish = () =>
      checkShow('List options', /^Session display/, ['Agent avatar', 'Time', 'Worktree'], ['Project', 'Model'])
    await checkEnglish()

    view.rerender(work('hidden'))
    await act(() => testI18n.changeLanguage('zh-CN'))
    // Pre-render with Chinese host strings but the English plugin fallback, before the bundle arrives.
    view.rerender(work('hidden'))
    pending.resolve()
    await waitFor(() => expect(testI18n.hasResourceBundle('zh-CN', getPluginI18nNamespace(vcs.id))).toBe(true))
    view.rerender(work('visible'))
    await checkShow('列表选项', /^会话显示/, ['智能体头像', '时间', '工作树'], ['项目', '模型'])

    view.rerender(work('hidden'))
    await act(() => testI18n.changeLanguage('en-US'))
    view.rerender(work('visible'))
    await checkEnglish()
  })

  it('labels the published Git worktree toggle in Simplified Chinese', async () => {
    const user = userEvent.setup()
    testI18n.addResourceBundle('zh-CN', 'translation', zhCN)
    await testI18n.changeLanguage('zh-CN')

    const registry = new PluginRegistry.UiPluginRegistry()
    const bridge = PluginRegistry.attachPluginI18nBridge(registry, testI18n)
    const request = vi.spyOn(ipcApi, 'request').mockResolvedValue(versionControlPublication)
    await registry.sync(versionControlPlugin, true, () => import('@renderer/components/plugins/surfaceModule'))
    onTestFinished(() => {
      request.mockRestore()
      registry.releaseInstallations()
      bridge.dispose()
    })
    badgeMocks.entries = [...registry.getExtensions(agentSessionSidebarBadgeSlot)]

    render(<SessionListOptionsMenu mode="workdir" onChange={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: '列表选项' }))
    await user.click(screen.getByRole('menuitem', { name: /^会话显示/ }))
    await user.keyboard('{ArrowRight}')

    expect(await screen.findByRole('menuitemcheckbox', { name: '工作树' })).toBeInTheDocument()
  })
})
