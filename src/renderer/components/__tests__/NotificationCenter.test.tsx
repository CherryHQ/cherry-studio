import { MockDataApiUtils, mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactNode, useState } from 'react'
import { getI18n } from 'react-i18next'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@cherrystudio/ui'
import { TabsContext, type TabsContextValue } from '@renderer/hooks/tab'
import { appUpdateCheckService } from '@renderer/services/AppUpdateCheckService'
import { DefaultSharedCache } from '@shared/data/cache/cacheSchemas'
import type { NotificationRecord } from '@shared/data/types/notification'

import { NotificationCenterButton, NotificationCenterProvider } from '../NotificationCenter'
import { UserAccountPanel } from '../UserAccountPanel'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')

// Selecting an entry closes the account menu, like in the sidebar.
function MenuHost({ children, keepOpen = false }: { children: ReactNode; keepOpen?: boolean }) {
  const [open, setOpen] = useState(true)
  return (
    <DropdownMenu modal={false} open={open} onOpenChange={(next) => setOpen(keepOpen || next)}>
      <DropdownMenuTrigger>Account</DropdownMenuTrigger>
      <DropdownMenuContent aria-label="Account menu" onCloseAutoFocus={(event) => event.preventDefault()}>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

describe('NotificationCenter reading', () => {
  beforeEach(async () => {
    MockDataApiUtils.resetMocks()
    vi.clearAllMocks()
    vi.mocked(window.api.ipcApi.request).mockResolvedValue({ ok: true, data: undefined })
    await getI18n().changeLanguage('en-us')
  })

  afterEach(async () => {
    // Radix focus scopes restore focus on a timer after unmount; let it run before jsdom tears down.
    cleanup()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  it('shows only an unread dot and closes on toggle, Escape and outside pointer interaction without marking read', async () => {
    mockDataApiService.get.mockImplementation(async (path) =>
      path === '/notifications' ? { items: [] } : { count: 120 }
    )
    const user = userEvent.setup()
    const outside = vi.fn()
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <NotificationCenterProvider>
          <MenuHost keepOpen>
            <NotificationCenterButton />
          </MenuHost>
          <button type="button" onClick={outside}>
            Outside action
          </button>
        </NotificationCenterProvider>
      </SWRConfig>
    )
    const bell = await screen.findByRole('menuitem', { name: /Notifications/ })
    await user.click(bell)
    expect(await screen.findByRole('dialog')).toBeVisible()
    expect(screen.queryByText('120')).not.toBeInTheDocument()
    expect(screen.queryByText('99+')).not.toBeInTheDocument()
    expect(screen.queryByRole('tab')).not.toBeInTheDocument()
    expect(document.querySelector('[data-slot="drawer-overlay"]')).toBeNull()
    expect(mockDataApiService.patch).not.toHaveBeenCalled()
    await user.click(bell)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await user.click(bell)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await user.click(bell)
    await user.click(screen.getByRole('button', { name: 'Outside action' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(outside).toHaveBeenCalledOnce()
    expect(mockDataApiService.patch).not.toHaveBeenCalled()
  })

  it('keeps unread state on the account-menu entry until notifications are marked read', async () => {
    let unread = 2
    mockDataApiService.get.mockImplementation(async (path) =>
      path === '/notifications/unread-count' ? { count: unread } : { items: [] }
    )
    mockDataApiService.post.mockImplementation(async () => {
      unread = 0
      return undefined
    })
    const closeMenu = vi.fn()
    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <NotificationCenterProvider>
          <MenuHost>
            <UserAccountPanel onRequestClose={closeMenu} />
          </MenuHost>
        </NotificationCenterProvider>
      </SWRConfig>
    )
    const entry = await screen.findByRole('menuitem', { name: 'Notifications' })
    await waitFor(() => expect(entry).toHaveAccessibleDescription(getI18n().t('notification.center.unread')))
    await user.click(entry)
    expect(closeMenu).toHaveBeenCalledOnce()
    expect(await screen.findByRole('dialog')).toBeVisible()
    expect(mockDataApiService.patch).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Mark all as read' }))
  })

  it('tells the user when a downloaded release cannot open its install dialog', async () => {
    const meta = document.createElement('meta')
    meta.setAttribute('name', 'logger-window-source')
    meta.setAttribute('content', 'mainWindow')
    document.head.appendChild(meta)
    appUpdateCheckService.registerUpdateDialog(() => Promise.reject(new Error('chunk failed to load')))
    MockUseCacheUtils.setSharedCacheValue('app.dist.update_status', {
      ...DefaultSharedCache['app.dist.update_status'],
      available: true,
      downloaded: true,
      info: { version: '2.1.0', files: [], path: '', sha512: '', releaseDate: '' }
    })
    const release: NotificationRecord = {
      id: '00000000-0000-4000-8000-000000000001',
      eventKey: 'release:2.1.0',
      category: 'system',
      kind: 'release',
      title: 'Cherry Studio 2.1.0',
      message: '',
      createdAt: Date.now(),
      readAt: Date.now(),
      dismissedAt: null,
      target: { kind: 'release', version: '2.1.0', releaseNotes: '' }
    }
    mockDataApiService.get.mockImplementation(async (path) =>
      path === '/notifications' ? { items: [release] } : { count: 0 }
    )
    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <NotificationCenterProvider>
          <MenuHost>
            <NotificationCenterButton />
          </MenuHost>
        </NotificationCenterProvider>
      </SWRConfig>
    )
    await user.click(await screen.findByRole('menuitem', { name: /Notifications/ }))
    await user.click(await screen.findByRole('button', { name: 'Cherry Studio 2.1.0' }))
    await user.click(await screen.findByRole('button', { name: getI18n().t('update.install') }))

    expect(await screen.findByRole('alert')).toHaveTextContent(getI18n().t('settings.about.updateError'))
    meta.remove()
    MockUseCacheUtils.resetMocks()
  })

  it.each([
    ['left', undefined],
    ['right', 'right']
  ] as const)('opens the drawer from the %s side of its trigger', async (side, drawerSide) => {
    mockDataApiService.get.mockImplementation(async (path) =>
      path === '/notifications' ? { items: [] } : { count: 0 }
    )
    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <NotificationCenterProvider>
          <MenuHost>
            <NotificationCenterButton drawerSide={drawerSide} />
          </MenuHost>
        </NotificationCenterProvider>
      </SWRConfig>
    )
    await user.click(await screen.findByRole('menuitem', { name: /Notifications/ }))
    const drawer = await screen.findByRole('dialog')
    expect(drawer).toHaveAttribute('data-vaul-drawer-direction', side)
    expect(drawer.style.getPropertyValue(side)).toBe('0px')
  })

  it('closes when the user navigates to another page', async () => {
    mockDataApiService.get.mockImplementation(async (path) =>
      path === '/notifications' ? { items: [] } : { count: 0 }
    )
    const user = userEvent.setup()
    const page = (url: string) =>
      ({ activeTabId: 'tab-1', tabs: [{ id: 'tab-1', type: 'route', url, title: url }] }) as unknown as TabsContextValue
    const app = (url: string) => (
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <TabsContext value={page(url)}>
          <NotificationCenterProvider>
            <MenuHost>
              <NotificationCenterButton />
            </MenuHost>
          </NotificationCenterProvider>
        </TabsContext>
      </SWRConfig>
    )
    const { rerender } = render(app('/app/chat'))
    await user.click(await screen.findByRole('menuitem', { name: /Notifications/ }))
    expect(await screen.findByRole('dialog')).toBeVisible()
    rerender(app('/settings/provider'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it.each([
    ['assistant', 'prefixed'],
    ['agent', 'prefixed'],
    ['assistant', 'reply-only'],
    ['agent', 'reply-only'],
    ['assistant', 'name-only'],
    ['agent', 'name-only'],
    ['assistant', 'legacy-prefixed'],
    ['agent', 'legacy-prefixed'],
    ['assistant', 'legacy-name-only'],
    ['agent', 'legacy-name-only']
  ] as const)(
    'shows the %s %s success excerpt while keeping failed and scheduled outcomes compact',
    async (source, shape) => {
      const hasReply = shape === 'prefixed' || shape === 'reply-only' || shape === 'legacy-prefixed'
      const message =
        shape === 'reply-only'
          ? 'Brief reply excerpt'
          : hasReply
            ? 'Conversation name to hide\nBrief reply excerpt'
            : 'Conversation name to hide'
      const records: NotificationRecord[] = [
        {
          id: 'c4519cf1-0405-4eb1-a18c-17b263872413',
          eventKey: 'agent-result',
          category: 'system',
          kind: 'task-result',
          title: 'Hidden conversation title',
          message: 'Hidden error details',
          createdAt: Date.now(),
          readAt: null,
          dismissedAt: null,
          target: {
            kind: 'conversation',
            conversationType: 'agent',
            conversationId: 'session',
            result: {
              source: 'agent',
              status: 'failed',
              name: 'Hidden conversation name',
              actor: { name: 'Old agent', emoji: '🍒' },
              durationMs: 12000,
              errorSummary: 'Hidden error details'
            }
          }
        },
        {
          id: 'c4519cf1-0405-4eb1-a18c-17b263872414',
          eventKey: 'assistant-result',
          category: 'system',
          kind: 'queue-completion',
          title: 'Hidden batch count',
          message,
          createdAt: Date.now() - 1000,
          readAt: null,
          dismissedAt: null,
          target: {
            kind: 'conversation',
            conversationType: source,
            conversationId: 'topic',
            ...(shape.startsWith('legacy-') ? {} : { replyPreview: hasReply ? 'Brief reply excerpt' : '' })
          }
        },
        {
          id: 'c4519cf1-0405-4eb1-a18c-17b263872415',
          eventKey: 'scheduled-result',
          category: 'system',
          kind: 'task-result',
          title: 'Hidden result title',
          message: 'Hidden task detail',
          createdAt: Date.now() - 2000,
          readAt: null,
          dismissedAt: null,
          target: {
            kind: 'scheduled-task',
            taskId: 'deleted-task',
            result: { source: 'scheduled-task', status: 'interrupted', name: 'Saved scheduled task' }
          }
        }
      ]
      mockDataApiService.get.mockImplementation(async (path) => {
        if (path === '/notifications') return { items: records }
        if (path === '/notifications/unread-count') return { count: 3 }
        if (path === '/agent-sessions/session') return { agentId: 'agent' }
        if (path === '/agents/agent') return { name: 'Current agent', configuration: { avatar: '🍒' } }
        if (path === '/agent-sessions/topic') return { agentId: 'completed-agent' }
        if (path === '/agents/completed-agent') return { name: 'Completed source', configuration: { avatar: '🍒' } }
        if (path === '/topics/topic') return { assistantId: 'assistant' }
        if (path === '/assistants/assistant') return { name: 'Completed source', emoji: '🤖' }
        throw new Error('Deleted source')
      })
      const user = userEvent.setup()
      render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          <NotificationCenterProvider>
            <MenuHost>
              <NotificationCenterButton />
            </MenuHost>
          </NotificationCenterProvider>
        </SWRConfig>
      )
      await user.click(await screen.findByRole('menuitem', { name: /Notifications/ }))
      expect(await screen.findByText('Current agent')).toBeVisible()
      expect(await screen.findByText('Completed source')).toBeVisible()
      expect(await screen.findByText('Saved scheduled task')).toBeVisible()
      for (const label of ['Failed', hasReply ? 'Brief reply excerpt' : 'Completed', 'Interrupted'])
        expect(screen.getByText(label)).toBeVisible()
      expect(screen.queryByText('Old agent')).not.toBeInTheDocument()
      expect(screen.queryByText(/Conversation name to hide/)).not.toBeInTheDocument()
      for (const record of records) {
        const list = screen.getByRole('list', { name: 'Notification center' })
        expect(within(list).queryByText(record.title)).not.toBeInTheDocument()
        if (record.kind !== 'queue-completion') expect(within(list).queryByText(record.message)).not.toBeInTheDocument()
      }
      expect(mockDataApiService.patch).not.toHaveBeenCalled()
    }
  )

  it.each([null, 1])('only persists unread announcements (readAt=%s)', async (readAt) => {
    const content =
      '**中文** 😀\n<b>Full announcement details</b>\n[link](https://example.com)\n' + '完整公告内容。'.repeat(30)
    const record: NotificationRecord = {
      id: 'c4519cf1-0405-4eb1-a18c-17b263872413',
      eventKey: 'announcement:reading',
      category: 'official',
      kind: 'announcement',
      title: 'Product announcement',
      message: 'Announcement preview',
      createdAt: 1,
      readAt,
      dismissedAt: null,
      target: { kind: 'announcement', content, url: 'https://example.com/news' }
    }
    mockDataApiService.get.mockImplementation(async (path) =>
      path === '/notifications' ? { items: [{ ...record }] } : { count: record.readAt === null ? 1 : 0 }
    )
    mockDataApiService.patch.mockImplementation(async () => {
      record.readAt = 2
    })
    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <NotificationCenterProvider>
          <MenuHost>
            <NotificationCenterButton />
          </MenuHost>
        </NotificationCenterProvider>
      </SWRConfig>
    )
    await user.click(await screen.findByRole('menuitem', { name: 'Notifications' }))
    const item = await screen.findByRole('button', { name: record.title })
    expect(item).toHaveAccessibleDescription(readAt === null ? 'Unread' : '')
    expect(item).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(record.message)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open' })).not.toBeInTheDocument()
    const previewText = '中文 😀\n<b>Full announcement details</b>\nlink\n' + '完整公告内容。'.repeat(30)
    const preview = within(item).getByText(previewText, { normalizer: (text) => text })
    expect(preview).toHaveClass('[mask-image:linear-gradient(to_bottom,black_75%,transparent)]')
    expect(screen.queryByRole('link', { name: 'link' })).not.toBeInTheDocument()
    await user.click(item)
    // The expanded body renders Markdown outside the item button so links stay interactive.
    const body = await screen.findByText((_, element) => element?.id === `notification-${record.id}`)
    expect(body).toBeVisible()
    expect(item).not.toContainElement(body)
    expect(item).toHaveAttribute('aria-expanded', 'true')
    await waitFor(() => {
      expect(item).toHaveAccessibleDescription('')
    })
    expect(within(item).queryByText(previewText, { normalizer: (text) => text })).not.toBeInTheDocument()
    expect(within(body).getByText('中文').tagName).toBe('STRONG')
    expect(body).toHaveTextContent('<b>Full announcement details</b>')
    expect(body.querySelector('b')).toBeNull()
    const link = within(body).getByRole('link', { name: 'link' })
    expect(link).toHaveAttribute('href', 'https://example.com/')
    await user.click(link)
    expect(window.api.ipcApi.request).toHaveBeenCalledWith('system.shell.open_website', 'https://example.com/')
    await user.click(screen.getByRole('button', { name: 'Open' }))
    expect(window.api.ipcApi.request).toHaveBeenCalledWith('system.shell.open_website', 'https://example.com/news')
    await user.click(item)
    await waitFor(() => expect(item).toHaveAttribute('aria-expanded', 'false'))
    expect(screen.queryByRole('link', { name: 'link' })).not.toBeInTheDocument()
    expect(within(item).getByText(previewText, { normalizer: (text) => text })).toBeVisible()
    await user.click(item)
    expect(await screen.findByRole('link', { name: 'link' })).toBeVisible()
    expect(record.readAt).not.toBeNull()
    expect(mockDataApiService.patch).toHaveBeenCalledTimes(readAt === null ? 1 : 0)
    if (readAt === null) {
      expect(mockDataApiService.patch).toHaveBeenCalledWith(`/notifications/${record.id}`, {
        body: { read: true },
        query: undefined
      })
    }
  })
})
