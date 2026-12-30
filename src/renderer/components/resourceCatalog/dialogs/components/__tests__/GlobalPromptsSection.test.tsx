// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GlobalPromptsSection } from '../GlobalPromptsSection'

const globalPrompt = {
  id: '018f8f16-3540-7cc2-b3cc-11ef1e3f35ac',
  title: 'Global prompt',
  content: 'First line\n  second   line',
  visibility: 'global' as const,
  orderKey: 'a0',
  createdAt: '2026-05-01T00:00:00.000Z',
  updatedAt: '2026-05-01T00:00:00.000Z'
}

const secondGlobalPrompt = {
  ...globalPrompt,
  id: '018f8f16-3540-7cc2-b3cc-11ef1e3f35ad',
  title: 'Second global prompt',
  content: '',
  orderKey: 'a1'
}

const restrictedPrompt = {
  ...globalPrompt,
  id: '018f8f16-3540-7cc2-b3cc-11ef1e3f35ae',
  title: 'Restricted prompt',
  visibility: 'restricted' as const,
  orderKey: 'a2'
}

const mocks = vi.hoisted(() => ({
  refetch: vi.fn(),
  useQuery: vi.fn()
}))

vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useDataChange: vi.fn(),
  useQuery: (...args: unknown[]) => mocks.useQuery(...args)
}))

vi.mock('@cherrystudio/ui', () => ({
  Badge: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  ScrollArea: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  Button: ({ children, size, variant, ...props }: ComponentProps<'button'> & { size?: string; variant?: string }) => (
    <button type="button" {...props}>
      {children}
    </button>
  )
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.refetch.mockResolvedValue([globalPrompt])
})

afterEach(() => {
  cleanup()
})

describe('GlobalPromptsSection', () => {
  it('lists global prompts with the Global badge and no binding controls', async () => {
    const user = userEvent.setup()
    const onManageGlobal = vi.fn()
    mocks.useQuery.mockReturnValue({
      data: [globalPrompt, restrictedPrompt, secondGlobalPrompt],
      error: undefined,
      isLoading: false,
      refetch: mocks.refetch
    })

    render(<GlobalPromptsSection enabled onManageGlobal={onManageGlobal} />)

    expect(mocks.useQuery).toHaveBeenCalledWith('/prompts', {
      enabled: true,
      query: { visibility: 'global' }
    })
    expect(screen.getByText('settings.prompts.globalSection')).toBeInTheDocument()
    // The section and its list must be able to shrink (scrolling internally)
    // instead of taking height from the prompt editor beside them.
    const section = screen.getByRole('region', { name: 'settings.prompts.globalSection' })
    expect(section).toHaveClass('min-h-0')
    expect(section.querySelector('.max-h-64')).toHaveClass('min-h-0')
    expect(screen.getByText('Global prompt')).toBeInTheDocument()
    expect(screen.getByText('First line second line')).toBeInTheDocument()
    expect(screen.getByText('Second global prompt')).toBeInTheDocument()
    expect(screen.getAllByText('settings.prompts.visibility.global.badge')).toHaveLength(2)
    // The restricted (bound) prompt is managed in Settings, not listed here.
    expect(screen.queryByText('Restricted prompt')).not.toBeInTheDocument()

    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toHaveTextContent('settings.prompts.manageGlobal')

    await user.click(buttons[0])
    expect(onManageGlobal).toHaveBeenCalledTimes(1)
  })

  it('renders nothing when there are no global prompts', () => {
    mocks.useQuery.mockReturnValue({ data: [], error: undefined, isLoading: false, refetch: mocks.refetch })

    render(<GlobalPromptsSection enabled />)

    expect(screen.queryByText('settings.prompts.globalSection')).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('renders nothing while loading or disabled', () => {
    mocks.useQuery.mockReturnValue({
      data: undefined,
      error: undefined,
      isLoading: true,
      refetch: mocks.refetch
    })
    const { rerender } = render(<GlobalPromptsSection enabled />)
    expect(screen.queryByText('settings.prompts.globalSection')).not.toBeInTheDocument()

    mocks.useQuery.mockReturnValue({
      data: [globalPrompt],
      error: undefined,
      isLoading: false,
      refetch: mocks.refetch
    })
    rerender(<GlobalPromptsSection enabled={false} />)
    expect(screen.queryByText('Global prompt')).not.toBeInTheDocument()
    expect(mocks.useQuery).toHaveBeenLastCalledWith('/prompts', {
      enabled: false,
      query: { visibility: 'global' }
    })
  })

  it('shows a retry action when loading global prompts fails', async () => {
    const user = userEvent.setup()
    mocks.useQuery.mockReturnValue({
      data: undefined,
      error: new Error('boom'),
      isLoading: false,
      refetch: mocks.refetch
    })

    render(<GlobalPromptsSection enabled />)

    expect(screen.getByText('settings.prompts.errors.loadFailed')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'common.retry' }))
    expect(mocks.refetch).toHaveBeenCalledTimes(1)
  })
})
