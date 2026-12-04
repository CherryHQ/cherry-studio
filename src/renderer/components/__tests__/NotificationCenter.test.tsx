import { MockDataApiUtils, mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { getI18n } from 'react-i18next'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { TabsContext, type TabsContextValue } from '@renderer/hooks/tab'
import type { NotificationRecord } from '@shared/data/types/notification'

import { NotificationCenterButton, NotificationCenterProvider } from '../NotificationCenter'
import { UserAccountPanel } from '../UserAccountPanel'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')

describe('NotificationCenter reading', () => {
  beforeEach(async () => {
    MockDataApiUtils.resetMocks()
    vi.clearAllMocks()
    vi.mocked(window.api.ipcApi.request).mockResolvedValue({ ok: true, data: undefined })
    await getI18n().changeLanguage('en-us')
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
          <NotificationCenterButton />
          <button type="button" onClick={outside}>
            Outside action
          </button>
        </NotificationCenterProvider>
      </SWRConfig>
    )
    const bell = await screen.findByRole('button', { name: /Notifications/ })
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
          <UserAccountPanel onRequestClose={closeMenu} />
        </NotificationCenterProvider>
      </SWRConfig>
    )
    const entry = await screen.findByRole('button', { name: 'Notifications' })
    await waitFor(() => expect(entry).toHaveAccessibleDescription(getI18n().t('notification.center.unread')))
    await user.click(entry)
    expect(closeMenu).toHaveBeenCalledOnce()
    expect(await screen.findByRole('dialog')).toBeVisible()
    expect(entry).toHaveAccessibleDescription(getI18n().t('notification.center.unread'))
    expect(mockDataApiService.patch).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Mark all as read' }))
    await waitFor(() => expect(entry).not.toHaveAttribute('aria-describedby'))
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
          <NotificationCenterButton drawerSide={drawerSide} />
        </NotificationCenterProvider>
      </SWRConfig>
    )
    await user.click(await screen.findByRole('button', { name: /Notifications/ }))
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
            <NotificationCenterButton />
          </NotificationCenterProvider>
        </TabsContext>
      </SWRConfig>
    )
    const { rerender } = render(app('/app/chat'))
    await user.click(await screen.findByRole('button', { name: /Notifications/ }))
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
            <NotificationCenterButton />
          </NotificationCenterProvider>
        </SWRConfig>
      )
      await user.click(await screen.findByRole('button', { name: /Notifications/ }))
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
          <NotificationCenterButton />
        </NotificationCenterProvider>
      </SWRConfig>
    )
    await user.click(await screen.findByRole('button', { name: 'Notifications' }))
    const item = await screen.findByRole('button', { name: record.title })
    const bell = screen.getByRole('button', { name: 'Notifications' })
    expect(item).toHaveAccessibleDescription(readAt === null ? 'Unread' : '')
    expect(bell).toHaveAccessibleDescription(readAt === null ? 'Unread' : '')
    expect(item).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(record.message)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open' })).not.toBeInTheDocument()
    const previewText = content
    const preview = within(item).getByText(previewText, { normalizer: (text) => text })
    // The collapsed preview fades; expansion must remove this mask in place.
    expect(preview).toHaveClass('[mask-image:linear-gradient(to_bottom,black_75%,transparent)]')
    await user.click(item)
    const body = await within(item).findByText(content, { normalizer: (text) => text })
    expect(body).toBeVisible()
    expect(item).toHaveAttribute('aria-expanded', 'true')
    await waitFor(() => {
      expect(item).toHaveAccessibleDescription('')
      expect(bell).toHaveAccessibleDescription('')
    })
    expect(screen.getAllByText(content, { normalizer: (text) => text })).toHaveLength(1)
    expect(body).not.toHaveClass('[mask-image:linear-gradient(to_bottom,black_75%,transparent)]')
    expect(body.textContent).toBe(content)
    expect(screen.queryByRole('link', { name: 'link' })).not.toBeInTheDocument()
    // Preserving line breaks is part of the announcement text contract.
    expect(body).toHaveClass('whitespace-pre-wrap')
    await user.click(screen.getByRole('button', { name: 'Open' }))
    expect(window.api.ipcApi.request).toHaveBeenCalledWith('system.shell.open_website', 'https://example.com/news')
    await user.click(item)
    await waitFor(() => expect(item).toHaveAttribute('aria-expanded', 'false'))
    expect(item).toHaveAttribute('aria-expanded', 'false')
    expect(within(item).getByText(previewText, { normalizer: (text) => text })).toBeVisible()
    await user.click(item)
    expect(await screen.findByText(content, { normalizer: (text) => text })).toBeVisible()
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

describe('NotificationCenter bulk actions and unread-only filter', () => {
  const makeRecord = (id: string, title: string, overrides: Partial<NotificationRecord> = {}): NotificationRecord => ({
    id,
    eventKey: `event:${id}`,
    category: 'system',
    kind: 'announcement',
    title,
    message: `${title} message`,
    createdAt: Date.now(),
    readAt: null,
    dismissedAt: null,
    target: null,
    ...overrides
  })

  function setupNotificationStore(initialRecords: NotificationRecord[]) {
    const records = initialRecords.map((record) => ({ ...record }))
    mockDataApiService.get.mockImplementation(async (path) => {
      if (path === '/notifications') {
        return { items: records.filter((record) => record.dismissedAt === null).map((record) => ({ ...record })) }
      }
      if (path === '/notifications/unread-count') {
        return { count: records.filter((record) => record.dismissedAt === null && record.readAt === null).length }
      }
      return { items: [] }
    })
    mockDataApiService.post.mockImplementation(async (path, options) => {
      const now = Date.now()
      if (path === '/notifications/read-all') {
        for (const record of records) {
          if (record.dismissedAt === null && record.readAt === null) record.readAt = now
        }
        return undefined
      }
      if (path === '/notifications/read-batch') {
        const ids = new Set((options?.body as { ids?: string[] } | undefined)?.ids ?? [])
        for (const record of records) {
          if (ids.has(record.id) && record.dismissedAt === null && record.readAt === null) record.readAt = now
        }
        return undefined
      }
      if (path === '/notifications/dismiss-batch') {
        const ids = new Set((options?.body as { ids?: string[] } | undefined)?.ids ?? [])
        for (const record of records) {
          if (ids.has(record.id) && record.dismissedAt === null) record.dismissedAt = now
        }
        return undefined
      }
      return undefined
    })
    mockDataApiService.patch.mockImplementation(async (path) => {
      const id = path.replace('/notifications/', '')
      const target = records.find((record) => record.id === id)
      if (target && target.dismissedAt === null && target.readAt === null) target.readAt = Date.now()
      return undefined
    })
    mockDataApiService.delete.mockImplementation(async (path) => {
      const id = path.replace('/notifications/', '')
      const target = records.find((record) => record.id === id)
      if (target && target.dismissedAt === null) target.dismissedAt = Date.now()
      return undefined
    })
    return records
  }

  beforeEach(async () => {
    MockDataApiUtils.resetMocks()
    vi.clearAllMocks()
    vi.mocked(window.api.ipcApi.request).mockResolvedValue({ ok: true, data: undefined })
    await getI18n().changeLanguage('en-us')
  })

  it('supports partial multi-select, mark-selected-read, and bulk clear with cancel and confirm', async () => {
    const firstId = '11111111-1111-4111-8111-111111111111'
    const secondId = '22222222-2222-4222-8222-222222222222'
    const thirdId = '33333333-3333-4333-8333-333333333333'
    setupNotificationStore([
      makeRecord(firstId, 'First notice', { createdAt: 300 }),
      makeRecord(secondId, 'Second notice', { createdAt: 200 }),
      makeRecord(thirdId, 'Third notice', { createdAt: 100, readAt: 50 })
    ])

    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <NotificationCenterProvider>
          <NotificationCenterButton />
        </NotificationCenterProvider>
      </SWRConfig>
    )

    await user.click(await screen.findByRole('button', { name: 'Notifications' }))
    const firstRowBtn = await screen.findByRole('button', { name: 'First notice' })
    const secondRowBtn = screen.getByRole('button', { name: 'Second notice' })
    const selectAll = screen.getByRole('checkbox', { name: 'Select all' })

    // Select first unread row only -> select-all becomes indeterminate.
    await user.click(screen.getByRole('checkbox', { name: 'Select First notice' }))
    expect(selectAll).toHaveAttribute('data-state', 'indeterminate')
    expect(screen.getByText('1 selected')).toBeVisible()

    // Cancel bulk clear -> confirm dialog closes, drawer and records remain intact.
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    const cancelConfirm = await screen.findByRole('dialog', { name: 'Clear selected notifications' })
    await user.click(within(cancelConfirm).getByRole('button', { name: 'Cancel' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Clear selected notifications' })).not.toBeInTheDocument()
    )
    expect(mockDataApiService.post).not.toHaveBeenCalledWith('/notifications/dismiss-batch', expect.anything())
    expect(screen.getByRole('button', { name: 'First notice' })).toBeVisible()

    // Mark selected read applies only to selected item and keeps it in the full list.
    await user.click(screen.getByRole('button', { name: 'Mark as read' }))
    await waitFor(() => expect(firstRowBtn).not.toHaveAttribute('aria-describedby'))
    expect(mockDataApiService.post).toHaveBeenCalledWith('/notifications/read-batch', {
      body: { ids: [firstId] },
      query: undefined
    })
    expect(secondRowBtn).toHaveAccessibleDescription('Unread')
    expect(screen.getByRole('button', { name: 'First notice' })).toBeVisible()

    // Select second row and confirm clear -> removes only the selected row.
    await user.click(screen.getByRole('checkbox', { name: 'Select Second notice' }))
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    const deleteConfirm = await screen.findByRole('dialog', { name: 'Clear selected notifications' })
    await user.click(within(deleteConfirm).getByRole('button', { name: 'Clear' }))

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Second notice' })).not.toBeInTheDocument())
    expect(mockDataApiService.post).toHaveBeenCalledWith('/notifications/dismiss-batch', {
      body: { ids: [secondId] },
      query: undefined
    })
    expect(screen.getByRole('button', { name: 'First notice' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Third notice' })).toBeVisible()

    // Select all visible items and confirm clear -> empties the list.
    await user.click(screen.getByRole('checkbox', { name: 'Select all' }))
    expect(selectAll).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    const clearAllConfirm = await screen.findByRole('dialog', { name: 'Clear selected notifications' })
    await user.click(within(clearAllConfirm).getByRole('button', { name: 'Clear' }))

    expect(await screen.findByText('No notifications')).toBeVisible()
    expect(mockDataApiService.post).toHaveBeenCalledWith('/notifications/dismiss-batch', {
      body: { ids: [firstId, thirdId] },
      query: undefined
    })
  })

  it('keeps keyboard focus in the drawer after cancelling or confirming bulk clear', async () => {
    setupNotificationStore([makeRecord('11111111-1111-4111-8111-111111111111', 'First notice')])

    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <NotificationCenterProvider>
          <NotificationCenterButton />
        </NotificationCenterProvider>
      </SWRConfig>
    )

    await user.tab()
    expect(screen.getByRole('button', { name: 'Notifications' })).toHaveFocus()
    await user.keyboard('{Enter}')
    const drawer = await screen.findByRole('dialog', { name: 'Notification center' })
    const selectNotice = await within(drawer).findByRole('checkbox', { name: 'Select First notice' })
    selectNotice.focus()
    await user.keyboard(' ')
    const clearButton = within(drawer).getByRole('button', { name: 'Clear' })
    await user.tab({ shift: true })
    expect(clearButton).toHaveFocus()

    const confirmationName = 'Clear selected notifications'
    await user.keyboard('{Enter}')
    await screen.findByRole('dialog', { name: confirmationName })
    await user.keyboard('{Escape}')
    await waitFor(() => expect(clearButton).toHaveFocus())

    await user.keyboard('{Enter}')
    const cancelDialog = await screen.findByRole('dialog', { name: confirmationName })
    expect(within(cancelDialog).getByRole('button', { name: 'Cancel' })).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(clearButton).toHaveFocus())

    await user.keyboard('{Enter}')
    const confirmDialog = await screen.findByRole('dialog', { name: confirmationName })
    await user.tab()
    expect(within(confirmDialog).getByRole('button', { name: 'Clear' })).toHaveFocus()
    await user.keyboard('{Enter}')

    expect(await within(drawer).findByText('No notifications')).toBeVisible()
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: confirmationName })).not.toBeInTheDocument()
      expect(clearButton).not.toBeInTheDocument()
      expect(drawer.contains(document.activeElement)).toBe(true)
    })
    await user.tab()
    expect(drawer).toBeVisible()
    expect(drawer.contains(document.activeElement)).toBe(true)
  })

  it('persists mark-all-as-read state across drawer reopen without removing notifications', async () => {
    setupNotificationStore([
      makeRecord('11111111-1111-4111-8111-111111111111', 'Alpha notice', { createdAt: 200 }),
      makeRecord('22222222-2222-4222-8222-222222222222', 'Beta notice', { createdAt: 100 })
    ])

    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <NotificationCenterProvider>
          <NotificationCenterButton />
        </NotificationCenterProvider>
      </SWRConfig>
    )

    const trigger = await screen.findByRole('button', { name: 'Notifications' })
    await waitFor(() => expect(trigger).toHaveAccessibleDescription('Unread'))
    await user.click(trigger)
    await screen.findByRole('button', { name: 'Alpha notice' })

    await user.click(screen.getByRole('button', { name: 'Mark all as read' }))
    await waitFor(() => expect(trigger).not.toHaveAttribute('aria-describedby'))
    expect(screen.getByRole('button', { name: 'Alpha notice' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Beta notice' })).toBeVisible()

    // Close and reopen drawer -> read state and items remain intact.
    await user.click(trigger)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await user.click(trigger)
    const reopenedAlpha = await screen.findByRole('button', { name: 'Alpha notice' })
    expect(reopenedAlpha).not.toHaveAttribute('aria-describedby')
    expect(screen.getByRole('button', { name: 'Beta notice' })).not.toHaveAttribute('aria-describedby')
    expect(trigger).not.toHaveAttribute('aria-describedby')
  })

  it('filters unread-only client-side, scopes select-all to visible unread items, and restores full list on toggle off', async () => {
    const unreadId = '11111111-1111-4111-8111-111111111111'
    const readId = '22222222-2222-4222-8222-222222222222'
    setupNotificationStore([
      makeRecord(unreadId, 'Unread item', { createdAt: 200 }),
      makeRecord(readId, 'Read item', { createdAt: 100, readAt: 50 })
    ])

    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <NotificationCenterProvider>
          <NotificationCenterButton />
        </NotificationCenterProvider>
      </SWRConfig>
    )

    await user.click(await screen.findByRole('button', { name: 'Notifications' }))
    expect(await screen.findByRole('button', { name: 'Unread item' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Read item' })).toBeVisible()

    // Pre-select read item, then enable Unread only -> read item hides and is pruned from selection.
    await user.click(screen.getByRole('checkbox', { name: 'Select Read item' }))
    const unreadOnlySwitch = screen.getByRole('switch', { name: 'Unread only' })
    await user.click(unreadOnlySwitch)

    expect(screen.queryByRole('button', { name: 'Read item' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Unread item' })).toBeVisible()
    expect(screen.queryByText(/selected/)).not.toBeInTheDocument()
    expect(mockDataApiService.get).toHaveBeenCalledWith('/notifications', { query: { limit: 50 } })

    // Select all under Unread only -> selects and clears only unread items.
    await user.click(screen.getByRole('checkbox', { name: 'Select all' }))
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    const confirm = await screen.findByRole('dialog', { name: 'Clear selected notifications' })
    await user.click(within(confirm).getByRole('button', { name: 'Clear' }))

    expect(await screen.findByText('No unread notifications')).toBeVisible()
    expect(mockDataApiService.post).toHaveBeenCalledWith('/notifications/dismiss-batch', {
      body: { ids: [unreadId] },
      query: undefined
    })

    // Toggling Unread only off shows the untouched read item again.
    await user.click(unreadOnlySwitch)
    expect(await screen.findByRole('button', { name: 'Read item' })).toBeVisible()
  })

  it('returns the row unchecked after mark-all-read hides it under Unread only', async () => {
    setupNotificationStore([makeRecord('11111111-1111-4111-8111-111111111111', 'Unread item')])

    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <NotificationCenterProvider>
          <NotificationCenterButton />
        </NotificationCenterProvider>
      </SWRConfig>
    )

    await user.click(await screen.findByRole('button', { name: 'Notifications' }))
    const unreadOnlySwitch = screen.getByRole('switch', { name: 'Unread only' })
    await user.click(unreadOnlySwitch)
    await user.click(await screen.findByRole('checkbox', { name: 'Select Unread item' }))
    expect(screen.getByText('1 selected')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Mark all as read' }))
    expect(await screen.findByText('No unread notifications')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Unread item' })).not.toBeInTheDocument()

    await user.click(unreadOnlySwitch)
    expect(await screen.findByRole('button', { name: 'Unread item' })).toBeVisible()
    expect(screen.getByRole('checkbox', { name: 'Select Unread item' })).not.toBeChecked()
    expect(screen.queryByText(/\d+ selected/)).not.toBeInTheDocument()
  })

  it('keeps release details visible after marking the row read until it is collapsed', async () => {
    const releaseNotes = 'Full release details'
    setupNotificationStore([
      makeRecord('11111111-1111-4111-8111-111111111111', 'Release notification', {
        kind: 'release',
        target: { kind: 'release', version: '2.0.0', releaseNotes }
      })
    ])

    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <NotificationCenterProvider>
          <NotificationCenterButton />
        </NotificationCenterProvider>
      </SWRConfig>
    )

    await user.click(await screen.findByRole('button', { name: 'Notifications' }))
    await user.click(screen.getByRole('switch', { name: 'Unread only' }))
    const releaseRow = await screen.findByRole('button', { name: 'Release notification', expanded: false })
    expect(releaseRow).toHaveAccessibleDescription('Unread')
    await user.click(releaseRow)

    const expandedRow = await screen.findByRole('button', { name: 'Release notification', expanded: true })
    await waitFor(() => expect(expandedRow).not.toHaveAttribute('aria-describedby'))
    expect(expandedRow).toBeVisible()
    expect(await screen.findByText(releaseNotes)).toBeVisible()

    await user.click(expandedRow)
    expect(await screen.findByText('No unread notifications')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Release notification' })).not.toBeInTheDocument()
    expect(screen.queryByText(releaseNotes)).not.toBeInTheDocument()
  })
})
