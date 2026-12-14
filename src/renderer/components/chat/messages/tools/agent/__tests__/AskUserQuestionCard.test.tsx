import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { ToolCallView } from '../../model/toolCallView'
import { AskUserQuestionCard } from '../AskUserQuestionCard'

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return { ...actual, useTranslation: () => ({ t: (key: string) => key }) }
})

describe('AskUserQuestionCard', () => {
  it('labels the answered box with text so the state does not depend on its color', async () => {
    const view: ToolCallView = {
      id: 'tool-1',
      identity: {
        toolCallId: 'call-1',
        wireName: 'AskUserQuestion',
        displayName: 'AskUserQuestion',
        toolType: 'builtin'
      },
      input: {
        questions: [{ id: 'q1', question: 'Which database?', header: 'DB', options: [], multiSelect: false }],
        answers: { q1: 'Postgres' }
      },
      execution: {
        phase: 'done',
        output: { storage: 'inline', raw: undefined, isError: false }
      },
      turnEnded: false
    }

    render(<AskUserQuestionCard view={view} />)
    await userEvent.click(screen.getByText('agent.askUserQuestion.title'))

    const answer = await screen.findByText('Postgres')
    const box = answer.parentElement as HTMLElement
    expect(box).toHaveTextContent('agent.askUserQuestion.answered')
    expect(box).toHaveTextContent('Postgres')
    expect(screen.getByText('agent.askUserQuestion.answered', { selector: 'span.text-foreground' })).toBeInTheDocument()
    expect(box.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })
})
