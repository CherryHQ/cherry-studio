import { MockCherrystudioUI } from '@test-mocks/renderer/CherrystudioUI'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { PromptSettings } from '../PromptSettings'

const prompts = [
  {
    id: '018f8f16-3540-7cc2-b3cc-11ef1e3f35ac',
    title: 'Global prompt',
    content: 'Available everywhere',
    orderKey: 'a0',
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-05-01T00:00:00.000Z'
  },
  {
    id: '018f8f16-3540-7cc2-b3cc-11ef1e3f35ad',
    title: 'Second prompt',
    content: 'Reusable everywhere too',
    orderKey: 'a1',
    createdAt: '2026-05-02T00:00:00.000Z',
    updatedAt: '2026-05-02T00:00:00.000Z'
  }
]

const mocks = vi.hoisted(() => ({
  applyReorderedList: vi.fn(),
  createPrompt: vi.fn(),
  deletePrompt: vi.fn(),
  refetch: vi.fn(),
  updatePrompt: vi.fn(),
  useQuery: vi.fn()
}))

vi.mock('@data/hooks/useDataApi', () => ({
  useDataChange: vi.fn(),
  useQuery: (...args: unknown[]) => mocks.useQuery(...args)
}))

vi.mock('@data/hooks/useReorder', () => ({
  useReorder: () => ({ applyReorderedList: mocks.applyReorderedList, isPending: false })
}))

vi.mock('@renderer/hooks/resourceCatalog', () => ({
  usePromptMutations: () => ({ createPrompt: mocks.createPrompt }),
  usePromptMutationsById: () => ({ deletePrompt: mocks.deletePrompt, updatePrompt: mocks.updatePrompt })
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/edit', () => ({
  PromptEditDialog: ({
    onSave,
    open,
    prompt
  }: {
    onSave: (value: { title: string; content: string }) => Promise<void>
    open: boolean
    prompt?: (typeof prompts)[number] | null
  }) =>
    open ? (
      <div data-testid="prompt-edit-dialog">
        <span>{prompt ? `edit:${prompt.title}` : 'create'}</span>
        <button type="button" onClick={() => void onSave({ title: 'Saved title', content: 'Saved content' })}>
          save prompt
        </button>
      </div>
    ) : null
}))

vi.mock('@renderer/services/toast', () => ({ toast: { error: vi.fn() } }))
vi.mock('@renderer/utils/error', () => ({
  formatErrorMessageWithPrefix: (_error: unknown, prefix: string) => prefix
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) => (options?.count === undefined ? key : `${key}:${options.count}`)
  })
}))

vi.mock('@cherrystudio/ui', () => ({
  Alert: ({ message }: { message: ReactNode }) => <div role="alert">{message}</div>,
  PageHeader: ({ title }: { title: ReactNode }) => <h2>{title}</h2>,
  Button: ({
    children,
    loading,
    size,
    variant,
    ...props
  }: ComponentProps<'button'> & { loading?: boolean; size?: string; variant?: string }) => {
    void loading
    void size
    void variant
    return (
      <button type="button" {...props}>
        {children}
      </button>
    )
  },
  ConfirmDialog: ({
    cancelText,
    confirmText,
    description,
    onConfirm,
    onOpenChange,
    open,
    title
  }: {
    cancelText: string
    confirmText: string
    description: ReactNode
    onConfirm: () => Promise<void>
    onOpenChange: (open: boolean) => void
    open: boolean
    title: string
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        <span>{description}</span>
        <button type="button" onClick={() => void onConfirm().catch(() => undefined)}>
          {confirmText}
        </button>
        <button type="button" onClick={() => onOpenChange(false)}>
          {cancelText}
        </button>
      </div>
    ) : null,
  DropdownMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({
    children,
    onSelect,
    variant,
    ...props
  }: {
    children: ReactNode
    onSelect?: () => void
    variant?: string
    'aria-label'?: string
  }) => {
    void variant
    return (
      <button type="button" onClick={onSelect} {...props}>
        {children}
      </button>
    )
  },
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  EmptyState: ({ title }: { title: ReactNode }) => <div>{title}</div>,
  HelpTooltip: MockCherrystudioUI.HelpTooltip,
  Input: (props: ComponentProps<'input'>) => <input {...props} />,
  ReorderableList: ({
    items,
    renderItem
  }: {
    items: typeof prompts
    renderItem: (prompt: (typeof prompts)[number], index: number, state: { dragHandleProps?: undefined }) => ReactNode
  }) => (
    <div>
      {items.map((prompt, index) => (
        <div key={prompt.id}>{renderItem(prompt, index, {})}</div>
      ))}
    </div>
  ),
  ScrollArea: MockCherrystudioUI.ScrollArea,
  Skeleton: (props: ComponentProps<'div'>) => <div {...props} />,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>
}))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.useQuery.mockImplementation((path: string) => {
    if (path === '/prompts') {
      return { data: prompts, error: undefined, isLoading: false, refetch: mocks.refetch }
    }
    return { data: [], error: undefined, isLoading: false, refetch: mocks.refetch }
  })
  mocks.createPrompt.mockResolvedValue(prompts[0])
  mocks.updatePrompt.mockResolvedValue(prompts[0])
  mocks.deletePrompt.mockResolvedValue(undefined)
})

describe('PromptSettings', () => {
  it('lists prompts from the settings route', () => {
    render(<PromptSettings />)

    expect(screen.getByText('Global prompt')).toBeInTheDocument()
    expect(screen.getByText('Second prompt')).toBeInTheDocument()
  })

  it('creates a prompt without visibility or bindings', async () => {
    const user = userEvent.setup()
    render(<PromptSettings />)

    await user.click(screen.getByRole('button', { name: 'settings.prompts.add' }))
    expect(screen.getByTestId('prompt-edit-dialog')).toHaveTextContent('create')
    await user.click(screen.getByRole('button', { name: 'save prompt' }))

    await waitFor(() =>
      expect(mocks.createPrompt).toHaveBeenCalledWith({
        title: 'Saved title',
        content: 'Saved content'
      })
    )
  })

  it('updates an existing prompt directly from the edit dialog', async () => {
    const user = userEvent.setup()
    render(<PromptSettings />)

    await user.click(screen.getByRole('button', { name: 'common.edit Second prompt' }))
    expect(screen.getByTestId('prompt-edit-dialog')).toHaveTextContent('edit:Second prompt')
    await user.click(screen.getByRole('button', { name: 'save prompt' }))

    await waitFor(() =>
      expect(mocks.updatePrompt).toHaveBeenCalledWith({
        title: 'Saved title',
        content: 'Saved content'
      })
    )
  })

  it('confirms deletion with settings.prompts.deleteConfirm', async () => {
    const user = userEvent.setup()
    render(<PromptSettings />)

    await user.click(screen.getByRole('button', { name: 'common.delete Second prompt' }))
    const dialog = screen.getByRole('dialog', { name: 'settings.prompts.delete' })
    expect(dialog).toHaveTextContent('settings.prompts.deleteConfirm')

    await user.click(screen.getByRole('button', { name: 'common.delete' }))
    await waitFor(() => expect(mocks.deletePrompt).toHaveBeenCalledTimes(1))
  })
})
