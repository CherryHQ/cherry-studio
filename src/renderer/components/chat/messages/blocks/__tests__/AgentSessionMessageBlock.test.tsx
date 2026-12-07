import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { AgentSessionMessageBlock } from '../AgentSessionMessageBlock'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@cherrystudio/ui', () => vi.importActual('@cherrystudio/ui'))
vi.mock('../../markdown/ChatMarkdown', () => ({
  default: ({ block }: { block: { content: string } }) => <div data-testid="external-markdown">{block.content}</div>
}))

describe('AgentSessionMessageBlock', () => {
  it('renders sender and recipient metadata with coalesced text and resource content', () => {
    render(
      <AgentSessionMessageBlock
        data={{
          messageId: 'm-1',
          senderSessionId: 'root',
          senderTitle: 'Coordinator',
          recipientSessionId: 'child-1',
          recipientTitle: 'Researcher',
          content: [
            { type: 'text', text: 'Inspect ' },
            { type: 'text', text: 'auth flow' },
            { type: 'resource_link', uri: 'https://example.com/spec', name: 'auth-spec' }
          ]
        }}
      />
    )

    expect(screen.getByText('local_agents.session_message')).toBeInTheDocument()
    expect(screen.getByText('Coordinator')).toBeInTheDocument()
    expect(screen.getByText('Researcher')).toBeInTheDocument()
    expect(screen.getByTestId('external-markdown')).toHaveTextContent('Inspect auth flow')
    expect(screen.getByText('auth-spec')).toBeInTheDocument()
  })

  it('returns null when content is empty or payload is invalid', () => {
    const { container: emptyContainer } = render(
      <AgentSessionMessageBlock
        data={{
          messageId: 'm-empty',
          senderSessionId: 'root',
          recipientSessionId: 'child-1',
          content: []
        }}
      />
    )
    expect(emptyContainer).toBeEmptyDOMElement()

    const { container: invalidContainer } = render(<AgentSessionMessageBlock data={{ bad: true }} />)
    expect(invalidContainer).toBeEmptyDOMElement()
  })
})
