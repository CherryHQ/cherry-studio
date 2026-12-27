import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { projectToolCall } from '../../model/projectToolCall'
import type { ToolCallView } from '../../model/toolCallView'
import { AskUserQuestionCard } from '../AskUserQuestionCard'

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return { ...actual, useTranslation: () => ({ t: (key: string) => key }) }
})

describe('AskUserQuestionCard', () => {
  it.each(['Alpha', 'Beta'])('restores the saved %s answer when a Pi Durable question is reopened', async (answer) => {
    const user = userEvent.setup()
    const question = 'Which release should we review next?'
    const questions = [
      { question, header: 'Release', options: [{ label: 'Alpha' }, { label: 'Beta' }], multiSelect: false }
    ]
    const part = {
      type: 'dynamic-tool',
      toolName: 'AskUserQuestion',
      toolCallId: `saved-${answer}`,
      state: 'output-available',
      input: { questions },
      output: {
        content: [{ type: 'text', text: 'The user answered your questions.' }],
        isError: false,
        details: { questions, answers: { [question]: answer }, outcome: 'answered' }
      }
    } as CherryMessagePart
    const view = projectToolCall(part)!

    render(<AskUserQuestionCard view={view} />)

    expect(screen.getByText('1 agent.askUserQuestion.answered')).toBeVisible()
    await user.click(screen.getByRole('button', { name: /agent.askUserQuestion.title/ }))
    expect(screen.getByText(question)).toBeVisible()
    expect(screen.getByText(answer)).toBeVisible()
  })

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
    expect(answer).toBeVisible()
    expect(screen.getByText('agent.askUserQuestion.answered')).toBeVisible()
  })
})
