import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockDataApiUtils, mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type * as ReactI18nextModule from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  readChatDraftCache,
  registerChatDraftPresence,
  writeChatDraftCache
} from '@renderer/components/composer/variants/chat/chatDraftCache'
import type { Tab } from '@renderer/hooks/tab'

import { SubWindowControls } from '../SubWindowControls'

const tab: Tab = {
  id: 'detached-tab-1',
  type: 'route',
  url: '/app/chat?topicId=topic-1',
  title: 'Daily Standup',
  icon: 'emoji:🤖'
}

// Detached sub-window hosts exactly one tab; controls read it directly.
vi.mock('@renderer/hooks/tab', () => ({
  useTabs: () => ({ tabs: [tab], activeTabId: 'detached-tab-1' })
}))

// Return the key verbatim (plus JSON options when interpolated) so assertions target stable i18n keys.
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18nextModule>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${JSON.stringify(options)}` : key)
  })
}))

// The controls talk to main only through the typed IpcApi facade.
const mocks = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mocks.request }, useIpcOn: vi.fn() }))

beforeEach(() => {
  mocks.request.mockReset().mockResolvedValue(true)
  MockCacheUtils.resetMocks()
  MockDataApiUtils.resetMocks()
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('SubWindowControls', () => {
  it('toggles always-on-top and reflects the pressed state', async () => {
    render(<SubWindowControls />)

    const pinButton = screen.getByRole('button', { name: 'subWindow.pin' })
    expect(pinButton).toHaveAttribute('aria-pressed', 'false')

    await act(async () => {
      fireEvent.click(pinButton)
    })
    expect(mocks.request).toHaveBeenCalledWith('window.sub.set_always_on_top', true)

    const unpinButton = screen.getByRole('button', { name: 'subWindow.unpin' })
    expect(unpinButton).toHaveAttribute('aria-pressed', 'true')

    await act(async () => {
      fireEvent.click(unpinButton)
    })
    expect(mocks.request).toHaveBeenLastCalledWith('window.sub.set_always_on_top', false)
  })

  it('does not flip pressed state when the pin API fails', async () => {
    mocks.request.mockResolvedValueOnce(false)
    render(<SubWindowControls />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'subWindow.pin' }))
    })
    expect(mocks.request).toHaveBeenCalledWith('window.sub.set_always_on_top', true)

    // API returned false → button keeps the "pin" affordance, still not pressed.
    expect(screen.getByRole('button', { name: 'subWindow.pin' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('re-attaches the active tab to the main window via tab.attach', () => {
    render(<SubWindowControls />)

    fireEvent.click(screen.getByRole('button', { name: 'subWindow.back_to_main' }))
    expect(mocks.request).toHaveBeenCalledWith('tab.attach', tab)
  })

  it('keeps the draft and detached window when returning is cancelled', () => {
    const draft = { ...readChatDraftCache('topic-1'), text: 'Unsent child-window draft' }
    writeChatDraftCache('topic-1', draft)
    render(<SubWindowControls />)

    fireEvent.click(screen.getByRole('button', { name: 'subWindow.back_to_main' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(mocks.request).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(mocks.request).not.toHaveBeenCalled()
    expect(readChatDraftCache('topic-1')).toEqual(draft)
  })

  it.each([
    { text: 'Unsent draft' },
    { files: [{ name: 'draft.pdf', path: '/tmp/draft.pdf' }] },
    { tokens: [{ id: 'quote-1', kind: 'quote', label: 'Quote', index: 0, textOffset: 0 }] },
    { knowledgeBaseIds: ['knowledge-1'] },
    { mentionedModelIds: ['provider::model'] }
  ])('requires explicit discard before returning with draft content %o', (content) => {
    writeChatDraftCache('topic-1', { ...readChatDraftCache('topic-1'), ...content } as Parameters<
      typeof writeChatDraftCache
    >[1])
    render(<SubWindowControls />)

    fireEvent.click(screen.getByRole('button', { name: 'subWindow.back_to_main' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(mocks.request).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'common.discard_changes' }))

    expect(mocks.request).toHaveBeenCalledExactlyOnceWith('tab.attach', tab)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('requires confirmation for a mounted draft even after the cache expires', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    writeChatDraftCache('topic-1', { ...readChatDraftCache('topic-1'), text: 'Unsent draft' })
    const release = registerChatDraftPresence('topic-1', () => true)
    try {
      render(<SubWindowControls />)
      clock.mockReturnValue(1000 + 25 * 60 * 60 * 1000)
      expect(readChatDraftCache('topic-1').text).toBe('')
      fireEvent.click(screen.getByRole('button', { name: 'subWindow.back_to_main' }))
      expect(screen.getByRole('dialog')).toBeInTheDocument()
      expect(mocks.request).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
      expect(mocks.request).not.toHaveBeenCalled()
    } finally {
      release()
      clock.mockRestore()
    }
  })

  it('confirms and names another conversation with an unsent draft when the active chat is empty (#29690)', async () => {
    const savedDraft = { ...readChatDraftCache('other-topic'), text: 'Unsent draft in A' }
    writeChatDraftCache('other-topic', savedDraft)
    mockDataApiService.get.mockResolvedValueOnce({ id: 'other-topic', name: 'Original Chat A' })
    const releaseActive = registerChatDraftPresence('topic-1', () => false)

    try {
      render(<SubWindowControls />)

      fireEvent.click(screen.getByRole('button', { name: 'subWindow.back_to_main' }))

      expect(screen.getByRole('dialog')).toBeInTheDocument()
      expect(mocks.request).not.toHaveBeenCalled()
      await waitFor(() => {
        expect(
          screen.getByText('subWindow.discard_drafts_description_single:{"topic":"Original Chat A"}')
        ).toBeInTheDocument()
      })

      fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(mocks.request).not.toHaveBeenCalled()
      expect(readChatDraftCache('other-topic')).toEqual(savedDraft)

      mockDataApiService.get.mockResolvedValueOnce({ id: 'other-topic', name: 'Original Chat A' })
      fireEvent.click(screen.getByRole('button', { name: 'subWindow.back_to_main' }))
      await waitFor(() => {
        expect(
          screen.getByText('subWindow.discard_drafts_description_single:{"topic":"Original Chat A"}')
        ).toBeInTheDocument()
      })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'common.discard_changes' }))
      })

      expect(mocks.request).toHaveBeenCalledExactlyOnceWith('tab.attach', tab)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    } finally {
      releaseActive()
    }
  })

  it('falls back to a generic window draft description when the topic lookup fails', async () => {
    writeChatDraftCache('other-topic', { ...readChatDraftCache('other-topic'), text: 'Unsent draft in A' })
    mockDataApiService.get.mockRejectedValueOnce(new Error('Topic lookup failed'))

    render(<SubWindowControls />)

    fireEvent.click(screen.getByRole('button', { name: 'subWindow.back_to_main' }))

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByText('subWindow.discard_drafts_description')).toBeInTheDocument()
    expect(mocks.request).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('names multiple conversations when several topics in the detached window have unsent drafts', async () => {
    writeChatDraftCache('topic-a', { ...readChatDraftCache('topic-a'), text: 'Draft A' })
    writeChatDraftCache('topic-c', { ...readChatDraftCache('topic-c'), text: 'Draft C' })
    mockDataApiService.get.mockImplementation(async (path: string) => {
      if (path === '/topics/topic-a') return { id: 'topic-a', name: 'Chat A' }
      if (path === '/topics/topic-c') return { id: 'topic-c', name: 'Chat C' }
      return { id: 'unknown', name: '' }
    })

    render(<SubWindowControls />)

    fireEvent.click(screen.getByRole('button', { name: 'subWindow.back_to_main' }))

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    await waitFor(() => {
      expect(
        screen.getByText('subWindow.discard_drafts_description_multiple:{"topics":"Chat A, Chat C"}')
      ).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it('returns immediately once another conversation draft is cleared or expires', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      writeChatDraftCache('other-topic', { ...readChatDraftCache('other-topic'), text: 'Temporary draft' })
      writeChatDraftCache('other-topic', { ...readChatDraftCache('other-topic'), text: '' })
      writeChatDraftCache('expired-topic', { ...readChatDraftCache('expired-topic'), text: 'Expired draft' })
      clock.mockReturnValue(1000 + 25 * 60 * 60 * 1000)

      render(<SubWindowControls />)

      fireEvent.click(screen.getByRole('button', { name: 'subWindow.back_to_main' }))

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(mocks.request).toHaveBeenCalledExactlyOnceWith('tab.attach', tab)
    } finally {
      clock.mockRestore()
    }
  })

  it('preserves the local draft when returning fails after confirmation', async () => {
    const draft = { ...readChatDraftCache('topic-1'), text: 'Keep after IPC failure' }
    writeChatDraftCache('topic-1', draft)
    mocks.request.mockRejectedValueOnce(new Error('Main window unavailable'))
    render(<SubWindowControls />)

    fireEvent.click(screen.getByRole('button', { name: 'subWindow.back_to_main' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.discard_changes' }))
    })

    expect(readChatDraftCache('topic-1')).toEqual(draft)
    fireEvent.click(screen.getByRole('button', { name: 'subWindow.back_to_main' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})
