import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { MechanismDemoCard } from '../MechanismDemoCard'
import { RedactionFlowDiagram } from '../RedactionFlowDiagram'

vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal())
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}))

describe('RedactionFlowDiagram and MechanismDemoCard', () => {
  it('renders empty state when there are no flow edges and aggregates overflow beyond top 3 providers', () => {
    const { rerender } = render(<RedactionFlowDiagram edges={[]} />)
    expect(screen.getByText('settings.redaction.flow.empty')).toBeInTheDocument()

    rerender(
      <RedactionFlowDiagram
        edges={[
          { sourceName: 'Codex', providerId: 'openai', providerName: 'OpenAI', redactedCount: 100, requestCount: 10 },
          {
            sourceName: 'Codex',
            providerId: 'anthropic',
            providerName: 'Anthropic',
            redactedCount: 80,
            requestCount: 8
          },
          { sourceName: 'Chat', providerId: 'google', providerName: 'Gemini', redactedCount: 40, requestCount: 4 },
          { sourceName: 'Chat', providerId: 'deepseek', providerName: 'DeepSeek', redactedCount: 10, requestCount: 2 }
        ]}
      />
    )
    expect(screen.getByText('OpenAI')).toBeInTheDocument()
    expect(screen.getByText('Anthropic')).toBeInTheDocument()
    expect(screen.getByText('Gemini')).toBeInTheDocument()
    expect(screen.getByText(/more_items/)).toBeInTheDocument()
    expect(screen.getByText('settings.redaction.flow.center_caption')).toBeInTheDocument()
  })

  it('expands MechanismDemoCard and lets users step through redaction and restoration', async () => {
    const user = userEvent.setup()
    render(<MechanismDemoCard />)

    const toggle = screen.getByRole('button', { name: /settings\.redaction\.demo\.title/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText(/sk-proj-9a8b7c6d5e4f/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /2\./ }))
    expect(screen.getByText(/\[CS_API_KEY_1\]/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /4\./ }))
    expect(screen.getByText(/Checked alice@example\.com/)).toBeInTheDocument()
  })
})
