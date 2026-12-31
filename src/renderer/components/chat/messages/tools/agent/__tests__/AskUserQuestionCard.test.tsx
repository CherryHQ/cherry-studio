import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { NormalToolResponse } from '@renderer/types/mcpTool'

import { AskUserQuestionCard } from '../AskUserQuestionCard'

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return { ...actual, useTranslation: () => ({ t: (key: string) => key }) }
})

describe('AskUserQuestionCard', () => {
  it('labels the answered box with text so the state does not depend on its color', async () => {
    const toolResponse = {
      id: 'tool-1',
      toolCallId: 'call-1',
      status: 'done',
      arguments: {
        questions: [{ id: 'q1', question: 'Which database?', header: 'DB', options: [], multiSelect: false }],
        answers: { q1: 'Postgres' }
      },
      response: undefined
    } as unknown as NormalToolResponse

    render(<AskUserQuestionCard toolResponse={toolResponse} />)
    await userEvent.click(screen.getByText('agent.askUserQuestion.title'))

    const answer = await screen.findByText('Postgres')
    const box = answer.parentElement as HTMLElement
    expect(box).toHaveTextContent('agent.askUserQuestion.answered')
    expect(box).toHaveTextContent('Postgres')
    expect(screen.getByText('agent.askUserQuestion.answered', { selector: 'span.text-foreground' })).toBeInTheDocument()
    expect(box.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    // Completion reads in the success family, not the brand colour that now sits next to error (#26612).
    expect(box.className).toContain('border-success-border')
    expect(box.className).toContain('bg-success-subtle')
    expect(box.className).not.toContain('primary')
    expect(answer.className).toContain('text-success-subtle-foreground')
  })
})
