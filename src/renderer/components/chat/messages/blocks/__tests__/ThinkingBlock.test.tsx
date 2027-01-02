import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getCachedMessageUiState, invalidateCachedMessageUiStates } from '@renderer/services/messageUiStateCache'

import { CompactLivePreviewContext } from '../../hooks/useMessageDisclosureState'
import { MessagePartsScopeProvider } from '../MessagePartsContext'
import ThinkingBlock from '../ThinkingBlock'

// Mock dependencies
const mockUseTranslation = vi.fn()
const mockRenderConfig = vi.hoisted(() => ({
  messageFont: 'sans-serif',
  fontSize: 14,
  thoughtAutoCollapse: true
}))
type ThinkingBlockFixture = {
  id: string
  content: string
  status: 'success' | 'streaming'
}

vi.mock('../../MessageListProvider', () => ({
  useMessageRenderConfig: () => mockRenderConfig
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => mockUseTranslation()
}))

// Mock Markdown component
vi.mock('@renderer/components/chat/messages/markdown/ChatMarkdown', () => ({
  __esModule: true,
  default: ({ block }: any) => (
    <div data-testid="mock-markdown" data-block-id={block.id}>
      Markdown: {block.content}
    </div>
  )
}))

// Mock ThinkingEffect component
vi.mock('../ThinkingEffect', () => ({
  __esModule: true,
  default: ({ isThinking, thinkingTimeText, expanded, trailing }: any) => (
    <div data-testid="mock-marquee-component" data-is-thinking={isThinking} data-expanded={expanded}>
      <div data-testid="thinking-time-text">{thinkingTimeText}</div>
      {trailing}
    </div>
  )
}))

describe('ThinkingBlock', () => {
  beforeEach(async () => {
    vi.useFakeTimers()
    invalidateCachedMessageUiStates(['thinking-test-message'])

    mockRenderConfig.messageFont = 'sans-serif'
    mockRenderConfig.fontSize = 14
    mockRenderConfig.thoughtAutoCollapse = true

    mockUseTranslation.mockReturnValue({
      t: (key: string) => {
        if (key === 'message.tools.placeholder.thinking') return 'Thinking'
        if (key === 'common.reasoning_content') return 'Deep reasoning'
        return key
      }
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  // Test data factory functions
  const createThinkingBlock = (overrides: Partial<ThinkingBlockFixture> = {}): ThinkingBlockFixture => ({
    id: 'test-thinking-block-1',
    status: 'success',
    content: 'I need to think about this carefully...',
    ...overrides
  })

  const renderThinkingBlock = (
    block: ThinkingBlockFixture,
    props: { showTitlePreview?: boolean; compactPreview?: boolean } = {}
  ) => {
    return render(
      <ThinkingBlock
        id={block.id}
        content={block.content}
        isStreaming={block.status === 'streaming'}
        showTitlePreview={props.showTitlePreview}
      />,
      {
        wrapper: ({ children }) => (
          <MessagePartsScopeProvider messageId="thinking-test-message" parts={[]}>
            {props.compactPreview ? (
              <CompactLivePreviewContext value={true}>{children}</CompactLivePreviewContext>
            ) : (
              children
            )}
          </MessagePartsScopeProvider>
        )
      }
    )
  }
  const getThinkingTimeText = () => screen.getByTestId('thinking-time-text')
  const getToggleButton = () => document.querySelector<HTMLElement>('[aria-controls][aria-expanded][role="button"]')!
  const getContentContainer = () => {
    const contentId = getToggleButton().getAttribute('aria-controls')
    if (!contentId) throw new Error('Missing thinking content id')
    return document.getElementById(contentId)?.closest<HTMLElement>('[data-slot=scroll-area]')
  }

  describe('basic rendering', () => {
    it('should render thinking content when provided', () => {
      const block = createThinkingBlock({ content: 'Deep thoughts about AI' })
      renderThinkingBlock(block)

      // User should see the thinking content
      expect(screen.getByText('Markdown: Deep thoughts about AI')).toBeInTheDocument()
    })

    it('should not render when content is empty', () => {
      const testCases = ['', undefined]

      testCases.forEach((content) => {
        const block = createThinkingBlock({ content: content as any })
        const { container, unmount } = renderThinkingBlock(block)
        expect(container.firstChild).toBeNull()
        unmount()
      })
    })

    it('should show a single-line reasoning preview in the title when enabled', () => {
      const block = createThinkingBlock({ content: 'First thought\n\nsecond thought\tthird thought' })
      renderThinkingBlock(block, { showTitlePreview: true })

      expect(screen.getByText('First thought second thought third thought')).toBeInTheDocument()
      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'false')
      expect(getContentContainer()).toHaveAttribute('hidden')
    })

    it('should show the latest completed segment after the preview has remained stable for one second', async () => {
      const block = createThinkingBlock({
        status: 'streaming',
        content: 'First line\nsecond thought in progress'
      })
      const { rerender } = renderThinkingBlock(block)

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'false')
      expect(getContentContainer()).toHaveAttribute('hidden')
      expect(within(getToggleButton()).getByText('First line')).toBeInTheDocument()
      expect(within(getToggleButton()).queryByText('second thought in progress')).toBeNull()

      rerender(
        <ThinkingBlock
          id={block.id}
          content={'First line\nsecond thought complete. third thought in progress'}
          isStreaming
        />
      )

      await act(() => vi.advanceTimersByTime(500))
      rerender(
        <ThinkingBlock
          id={block.id}
          content={'First line\nsecond thought complete. third thought complete. fourth thought in progress'}
          isStreaming
        />
      )

      await act(() => vi.advanceTimersByTime(499))
      expect(within(getToggleButton()).getByText('First line')).toBeInTheDocument()
      expect(within(getToggleButton()).queryByText('second thought complete.')).toBeNull()
      expect(within(getToggleButton()).queryByText('third thought complete.')).toBeNull()

      await act(() => vi.advanceTimersByTime(1))
      expect(within(getToggleButton()).getByText('third thought complete.')).toBeInTheDocument()
      expect(within(getToggleButton()).queryByText('fourth thought in progress')).toBeNull()
      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'false')
    })

    it('should keep unfinished streaming text out of the title until a segment is completed', () => {
      const block = createThinkingBlock({ status: 'streaming', content: 'Still thinking without a boundary' })
      renderThinkingBlock(block)

      expect(within(getToggleButton()).queryByText('Still thinking without a boundary')).toBeNull()
      expect(screen.getByTestId('thinking-loading-indicator')).toBeInTheDocument()
    })

    it('should wait for a following character before treating trailing ASCII punctuation as complete', () => {
      const block = createThinkingBlock({ status: 'streaming', content: 'First line\nVersion 3.' })
      const { rerender } = renderThinkingBlock(block)

      expect(within(getToggleButton()).getByText('First line')).toBeInTheDocument()
      expect(within(getToggleButton()).queryByText('Version 3.')).toBeNull()

      rerender(<ThinkingBlock id={block.id} content={'First line\nVersion 3.1 is still streaming'} isStreaming />)

      expect(within(getToggleButton()).getByText('First line')).toBeInTheDocument()
      expect(within(getToggleButton()).queryByText('Version 3.')).toBeNull()
    })

    it('should keep consecutive CJK sentence endings with the completed segment', () => {
      const block = createThinkingBlock({ status: 'streaming', content: '真的吗？！还要继续思考' })
      renderThinkingBlock(block)

      expect(within(getToggleButton()).getByText('真的吗？！')).toBeInTheDocument()
    })

    it('should show the loading indicator only while thinking is streaming', () => {
      const block = createThinkingBlock({ status: 'streaming' })
      const { rerender } = renderThinkingBlock(block)

      const indicator = screen.getByTestId('thinking-loading-indicator')
      expect(indicator).toBeInTheDocument()
      expect(indicator.className).toContain('animation-shimmer')
      expect(screen.queryByTestId('beat-loader')).toBeNull()

      rerender(<ThinkingBlock id={block.id} content={block.content} isStreaming={false} />)

      expect(screen.queryByTestId('thinking-loading-indicator')).toBeNull()
      expect(getThinkingTimeText()).toHaveTextContent('Deep reasoning')
    })
  })

  describe('collapse behavior', () => {
    it('should toggle expanded state when clicked', () => {
      const block = createThinkingBlock()
      renderThinkingBlock(block)

      fireEvent.click(getToggleButton())

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'true')
      expect(getContentContainer()).not.toHaveAttribute('hidden')
    })

    it('should restore the user-selected disclosure state after remounting', () => {
      const block = createThinkingBlock()
      const firstRender = renderThinkingBlock(block)

      fireEvent.click(getToggleButton())
      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'true')

      firstRender.unmount()
      renderThinkingBlock(block)

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'true')
    })

    it.each([true, false])('reconciles a preference changed while unmounted: %s', (initial) => {
      mockRenderConfig.thoughtAutoCollapse = initial
      const block = createThinkingBlock()
      const first = renderThinkingBlock(block)
      mockRenderConfig.thoughtAutoCollapse = !initial
      first.rerender(<ThinkingBlock id={block.id} content={block.content} isStreaming={false} />)
      expect(getToggleButton()).toHaveAttribute('aria-expanded', String(initial))
      first.unmount()
      mockRenderConfig.thoughtAutoCollapse = initial
      renderThinkingBlock(block)
      expect(getToggleButton()).toHaveAttribute('aria-expanded', String(!initial))
    })

    it.each([true, false])('preserves a manual choice with unchanged preference: %s', (initial) => {
      mockRenderConfig.thoughtAutoCollapse = initial
      const block = createThinkingBlock()
      const first = renderThinkingBlock(block)
      fireEvent.click(getToggleButton())
      expect(getToggleButton()).toHaveAttribute('aria-expanded', String(initial))
      first.unmount()
      renderThinkingBlock(block)
      expect(getToggleButton()).toHaveAttribute('aria-expanded', String(initial))
    })

    it('should render expanded by default when auto-collapse is disabled', () => {
      mockRenderConfig.thoughtAutoCollapse = false
      const block = createThinkingBlock()
      renderThinkingBlock(block)

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'true')
      expect(getContentContainer()).not.toHaveAttribute('hidden')
    })

    it('should collapse all blocks when auto-collapse is enabled', () => {
      mockRenderConfig.thoughtAutoCollapse = false
      const block = createThinkingBlock()
      const { rerender } = renderThinkingBlock(block)

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'true')

      mockRenderConfig.thoughtAutoCollapse = true
      rerender(<ThinkingBlock id={block.id} content={`${block.content} updated`} isStreaming={false} />)

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'false')
      expect(getContentContainer()).toHaveAttribute('hidden')
    })

    it('should expand all blocks when auto-collapse is disabled after being enabled', () => {
      mockRenderConfig.thoughtAutoCollapse = true
      const block = createThinkingBlock()
      const { rerender } = renderThinkingBlock(block)

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'false')

      mockRenderConfig.thoughtAutoCollapse = false
      rerender(<ThinkingBlock id={block.id} content={`${block.content} updated`} isStreaming={false} />)

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'true')
      expect(getContentContainer()).not.toHaveAttribute('hidden')
    })

    it('should start collapsed and stay collapsed when thinking ends', () => {
      mockRenderConfig.thoughtAutoCollapse = true
      const block = createThinkingBlock({ status: 'streaming' })
      const { rerender } = renderThinkingBlock(block)

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'false')
      expect(getContentContainer()).toHaveAttribute('hidden')

      rerender(<ThinkingBlock id={block.id} content={block.content} isStreaming={false} />)

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'false')
      expect(getContentContainer()).toHaveAttribute('hidden')
    })

    it('should keep streaming thinking expanded when auto-collapse is disabled', () => {
      mockRenderConfig.thoughtAutoCollapse = false
      const block = createThinkingBlock({ status: 'streaming' })
      const { rerender } = renderThinkingBlock(block)

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'true')

      rerender(<ThinkingBlock id={block.id} content={block.content} isStreaming={false} />)

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'true')
      expect(getContentContainer()).not.toHaveAttribute('hidden')
    })

    it('should auto-collapse manually expanded thinking when it finishes with auto-collapse on', () => {
      mockRenderConfig.thoughtAutoCollapse = true
      const block = createThinkingBlock({ status: 'streaming' })
      const { rerender } = renderThinkingBlock(block)

      fireEvent.click(getToggleButton())
      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'true')
      expect(getContentContainer()).not.toHaveAttribute('hidden')

      rerender(<ThinkingBlock id={block.id} content={block.content} isStreaming={false} />)

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'false')
      expect(getContentContainer()).toHaveAttribute('hidden')
    })

    it('should not write a closed override for an untouched compact live preview when streaming ends', () => {
      mockRenderConfig.thoughtAutoCollapse = true
      const block = createThinkingBlock({ status: 'streaming' })
      const preview = renderThinkingBlock(block, { compactPreview: true })

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'false')

      preview.rerender(<ThinkingBlock id={block.id} content={block.content} isStreaming={false} />)

      const disclosures = getCachedMessageUiState('thinking-test-message').disclosures ?? {}
      expect(disclosures[`reasoning:${block.id}`]).toBeUndefined()
      preview.unmount()

      // Disabling auto-collapse before the full row mounts must expand it; a
      // phantom `false` from the preview would otherwise win over the default.
      mockRenderConfig.thoughtAutoCollapse = false
      renderThinkingBlock(block)
      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'true')
      expect(getContentContainer()).not.toHaveAttribute('hidden')
    })

    it('should keep manually collapsed thinking closed when it finishes with auto-collapse off', () => {
      mockRenderConfig.thoughtAutoCollapse = false
      const block = createThinkingBlock({ status: 'streaming' })
      const { rerender } = renderThinkingBlock(block)

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'true')
      fireEvent.click(getToggleButton())
      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'false')

      rerender(<ThinkingBlock id={block.id} content={block.content} isStreaming={false} />)

      expect(getToggleButton()).toHaveAttribute('aria-expanded', 'false')
      expect(getContentContainer()).toHaveAttribute('hidden')
    })
  })

  describe('layout and readability', () => {
    it('bounds streaming thinking to the viewport while completed thinking reads at full height', () => {
      mockRenderConfig.thoughtAutoCollapse = false
      const streaming = renderThinkingBlock(createThinkingBlock({ status: 'streaming' }))

      // Bound streaming reasoning so the message list remains reachable.
      expect(getContentContainer()).toHaveClass('max-h-[min(32rem,60dvh)]')
      streaming.unmount()

      renderThinkingBlock(createThinkingBlock())

      // Completed reasoning renders at natural height for readability.
      expect(getContentContainer()).not.toHaveClass('max-h-[min(32rem,60dvh)]')
    })
  })

  it('follows streamed thinking only while the reader remains at the bottom', () => {
    mockRenderConfig.thoughtAutoCollapse = false
    let resize: (() => void) | undefined
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resize = () => callback([], this as unknown as ResizeObserver)
        }
        observe() {}
        disconnect() {}
      }
    )
    try {
      renderThinkingBlock(createThinkingBlock({ status: 'streaming' }))
      const panel = getContentContainer()!.querySelector<HTMLElement>('[data-slot=scroll-area-viewport]')!
      let height = 200
      Object.defineProperties(panel, {
        clientHeight: { configurable: true, get: () => 100 },
        scrollHeight: { configurable: true, get: () => height }
      })
      act(() => resize?.())
      expect(panel.scrollTop).toBe(100)
      panel.scrollTop = 25
      fireEvent.scroll(panel)
      height = 400
      act(() => resize?.())
      expect(panel.scrollTop).toBe(25)
      fireEvent.click(screen.getByRole('button', { name: 'chat.navigation.bottom' }))
      expect(panel.scrollTop).toBe(300)
      fireEvent.scroll(panel)
      height = 500
      act(() => resize?.())
      expect(panel.scrollTop).toBe(400)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  describe('integration and edge cases', () => {
    it('should handle content updates correctly', () => {
      const block1 = createThinkingBlock({ content: 'Original thought' })
      const { rerender } = renderThinkingBlock(block1)

      expect(screen.getByText('Markdown: Original thought')).toBeInTheDocument()

      const block2 = createThinkingBlock({ content: 'Updated thought' })
      rerender(<ThinkingBlock id={block2.id} content={block2.content} isStreaming={block2.status === 'streaming'} />)

      expect(screen.getByText('Markdown: Updated thought')).toBeInTheDocument()
      expect(screen.queryByText('Markdown: Original thought')).not.toBeInTheDocument()
    })
  })
})
