import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import MessageTranslate from '../MessageTranslate'

vi.mock('@cherrystudio/ui', () => ({
  Divider: ({ children }: any) => <div>{children}</div>,
  NormalTooltip: ({ children, content }: any) => (
    <div data-testid="tooltip" data-content={content}>
      {children}
    </div>
  )
}))

vi.mock('lucide-react', () => ({
  Languages: () => <span data-testid="languages-icon" />,
  Trash: () => <span data-testid="trash-icon" />
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@renderer/components/chat/messages/markdown/ChatMarkdown', () => ({
  __esModule: true,
  default: ({ block }: any) => <div data-testid="mock-markdown">{block.content}</div>
}))

const block = { id: 't1', status: 'done' as const, content: 'translated text' }

describe('MessageTranslate', () => {
  it('keeps waiting while a translated phrase is incomplete', async () => {
    const view = render(<MessageTranslate block={{ ...block, status: 'streaming', content: 'Not complete' }} />)
    expect(await screen.findByRole('status')).toBeVisible()
    expect(screen.getByTestId('mock-markdown')).toBeEmptyDOMElement()
    view.rerender(<MessageTranslate block={{ ...block, status: 'streaming', content: 'Not complete.' }} />)
    expect(await screen.findByText('Not complete.')).toBeVisible()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('renders completed translations even when the result matches the old loading label', () => {
    render(<MessageTranslate block={{ ...block, content: 'translate.processing' }} />)
    expect(screen.getByTestId('mock-markdown')).toHaveTextContent('translate.processing')
    expect(screen.getByTestId('mock-markdown').closest('[aria-busy]')).toHaveAttribute('aria-busy', 'false')
  })

  it('omits the delete button when onDelete is absent', () => {
    render(<MessageTranslate block={block} />)
    expect(screen.queryByTestId('trash-icon')).not.toBeInTheDocument()
  })

  it('calls onDelete when the delete button is clicked', () => {
    const onDelete = vi.fn()
    render(<MessageTranslate block={block} onDelete={onDelete} />)
    fireEvent.click(screen.getByRole('button'))
    expect(onDelete).toHaveBeenCalledTimes(1)
  })
})
