import { MockCherrystudioUI } from '@test-mocks/renderer/CherrystudioUI'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ComponentProps, type ReactNode, useState } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as AssistantCatalogPresetsModule from '@renderer/hooks/useAssistantCatalogPresets'
import { toast } from '@renderer/services/toast'
import * as fileUtils from '@renderer/utils/file'

import { AssistantLibraryDialog } from '../AssistantLibraryDialog'

const createAssistantMock = vi.fn(async () => ({ id: 'assistant-1' }))

type VirtualizerOptionsMock = {
  count: number
  estimateSize: () => number
  getScrollElement: () => HTMLElement | null
  overscan?: number
}

const virtualizerMocks = vi.hoisted(() => ({
  measureElement: vi.fn(),
  useVirtualizer: vi.fn((options: VirtualizerOptionsMock) => ({
    getTotalSize: () => options.count * 70,
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({
        index,
        key: index,
        size: 70,
        start: index * 70
      })),
    measureElement: virtualizerMocks.measureElement
  }))
}))

const assistantCatalogMocks = vi.hoisted(() => ({
  useRealHook: false,
  presetsFixture: [
    { id: 'p1', name: 'Web Generator', description: 'Build a web page', group: ['Featured'] },
    { id: 'p2', name: 'Chain of Thought', prompt: 'thinking protocol', group: ['Featured'] }
  ],
  state: {
    isLoading: false,
    presets: [
      { id: 'p1', name: 'Web Generator', description: 'Build a web page', group: ['Featured'] },
      { id: 'p2', name: 'Chain of Thought', prompt: 'thinking protocol', group: ['Featured'] }
    ]
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } })
}))

vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistantMutations: () => ({ createAssistant: createAssistantMock })
}))

vi.mock('@renderer/hooks/useAssistantCatalogPresets', async (importOriginal) => {
  const actual = await importOriginal<typeof AssistantCatalogPresetsModule>()
  return {
    ...actual,
    useAssistantCatalogPresets: (options: Parameters<typeof actual.useAssistantCatalogPresets>[0]) =>
      assistantCatalogMocks.useRealHook ? actual.useAssistantCatalogPresets(options) : assistantCatalogMocks.state
  }
})

vi.mock('@renderer/components/resourceCatalog/dialogs/detail', () => ({
  AssistantPresetPreviewDialog: ({ open }: { open: boolean }) => (open ? <div data-testid="preset-preview" /> : null)
}))

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: virtualizerMocks.useVirtualizer
}))

vi.mock('@cherrystudio/ui', () => {
  let dialogOnOpenChange: ((open: boolean) => void) | undefined

  return {
    ScrollArea: MockCherrystudioUI.ScrollArea,
    Dialog: ({
      children,
      onOpenChange,
      open
    }: {
      children?: ReactNode
      onOpenChange?: (open: boolean) => void
      open?: boolean
    }) => {
      dialogOnOpenChange = onOpenChange
      return open ? <>{children}</> : null
    },
    DialogContent: ({
      children,
      closeOnOverlayClick,
      ...props
    }: ComponentProps<'div'> & { closeOnOverlayClick?: boolean }) => {
      void closeOnOverlayClick
      return (
        <>
          <button type="button" data-testid="dialog-overlay" onClick={() => dialogOnOpenChange?.(false)} />
          <div {...props}>{children}</div>
        </>
      )
    },
    DialogHeader: ({ children }: { children?: ReactNode }) => <header>{children}</header>,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    EmptyState: ({ title }: { title?: string }) => <div data-testid="empty-state">{title}</div>,
    Input: (props: ComponentProps<'input'>) => <input {...props} />,
    Skeleton: (props: ComponentProps<'div'>) => <div data-testid="skeleton" {...props} />,
    Button: ({
      children,
      loading,
      size,
      variant,
      ...props
    }: ComponentProps<'button'> & { loading?: boolean; size?: string; variant?: string }) => {
      void size
      void variant
      return (
        <button type="button" data-loading={loading ? 'true' : undefined} {...props}>
          {children}
        </button>
      )
    }
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  assistantCatalogMocks.useRealHook = false
  virtualizerMocks.measureElement.mockClear()
  assistantCatalogMocks.state.isLoading = false
  assistantCatalogMocks.state.presets = assistantCatalogMocks.presetsFixture
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  MockUseCacheUtils.resetMocks()
})

function renderDialog(props: Partial<ComponentProps<typeof AssistantLibraryDialog>> = {}) {
  return render(<AssistantLibraryDialog open onOpenChange={vi.fn()} onAssistantAdded={vi.fn()} {...props} />)
}

function ControlledAssistantLibraryDialog(props: Partial<ComponentProps<typeof AssistantLibraryDialog>> = {}) {
  const [open, setOpen] = useState(true)

  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        open library
      </button>
      <AssistantLibraryDialog open={open} onOpenChange={setOpen} onAssistantAdded={vi.fn()} {...props} />
    </>
  )
}

describe('AssistantLibraryDialog', () => {
  it('restores presets when reopened after a transient catalog read failure', async () => {
    assistantCatalogMocks.useRealHook = true
    MockUseCacheUtils.setCacheValue('app.path.resources', '/resources')
    const read = vi
      .spyOn(fileUtils, 'readTextFile')
      .mockRejectedValueOnce(new Error('catalog unavailable'))
      .mockResolvedValue(JSON.stringify(assistantCatalogMocks.presetsFixture))
    const user = userEvent.setup()
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <ControlledAssistantLibraryDialog />
      </SWRConfig>
    )

    expect(await screen.findByText('library.assistant_catalog.empty_title')).toBeVisible()
    expect(read).toHaveBeenCalledTimes(1)
    await user.click(screen.getByTestId('dialog-overlay'))
    expect(screen.queryByText('library.assistant_catalog.empty_title')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'open library' }))
    expect(await screen.findByText('Web Generator')).toBeVisible()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('allows closing from the overlay', () => {
    const onOpenChange = vi.fn()
    renderDialog({ onOpenChange })

    screen.getByTestId('dialog-overlay').click()

    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('shows a loading skeleton instead of the empty state while presets load', () => {
    assistantCatalogMocks.state.isLoading = true
    assistantCatalogMocks.state.presets = []

    renderDialog()

    expect(screen.getByTestId('assistant-library-loading')).toBeInTheDocument()
    expect(screen.getAllByTestId('skeleton')).not.toHaveLength(0)
    expect(screen.queryByTestId('empty-state')).not.toBeInTheDocument()
  })

  it('adds a preset via createAssistant and swaps the row action to "go to chat"', async () => {
    const user = userEvent.setup()
    const onAssistantAdded = vi.fn()
    renderDialog({ onAssistantAdded })

    await screen.findByText('Web Generator')
    const addButtons = screen.getAllByText('library.assistant_catalog.add')
    await user.click(addButtons[0])

    await waitFor(() => expect(createAssistantMock).toHaveBeenCalledTimes(1))
    expect(createAssistantMock).toHaveBeenCalledWith(expect.objectContaining({ name: 'Web Generator' }))
    expect(onAssistantAdded).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith('common.add_success')
    expect(await screen.findByText('library.assistant_catalog.go_to_chat')).toBeInTheDocument()
  })

  it('clears added preset actions when the dialog closes', async () => {
    const user = userEvent.setup()
    render(<ControlledAssistantLibraryDialog />)

    await screen.findByText('Web Generator')
    await user.click(screen.getAllByText('library.assistant_catalog.add')[0])

    expect(await screen.findByText('library.assistant_catalog.go_to_chat')).toBeInTheDocument()

    await user.click(screen.getByTestId('dialog-overlay'))
    await waitFor(() => expect(screen.queryByTestId('assistant-library-dialog')).not.toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'open library' }))

    expect(await screen.findByText('Web Generator')).toBeInTheDocument()
    expect(screen.queryByText('library.assistant_catalog.go_to_chat')).not.toBeInTheDocument()
    expect(screen.getAllByText('library.assistant_catalog.add')).toHaveLength(2)
  })
})
