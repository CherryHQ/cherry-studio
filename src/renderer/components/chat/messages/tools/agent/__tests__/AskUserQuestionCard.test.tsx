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

    // The answered box reads in the success family, not the brand colour that sits next to error (#26612).
    const box = answer.parentElement as HTMLElement
    expect(box.className).toContain('border-success-border')
    expect(box.className).toContain('bg-success-subtle')
    expect(box.className).not.toContain('primary')
    expect(answer.className).toContain('text-success-subtle-foreground')
  })

  it('renders recommended answered options with a trailing icon and leaves custom answers untouched', async () => {
    const user = userEvent.setup()
    const view: ToolCallView = {
      id: 'tool-rec',
      identity: {
        toolCallId: 'call-rec',
        wireName: 'AskUserQuestion',
        displayName: 'AskUserQuestion',
        toolType: 'builtin'
      },
      input: {
        questions: [
          {
            id: 'q1',
            question: 'Select scope',
            header: 'Scope',
            options: [{ label: '(Recommended) Create all sub-issues' }, { label: 'Only P0（推荐）' }],
            multiSelect: true
          },
          {
            id: 'q2',
            question: 'Any notes?',
            header: 'Notes',
            options: [{ label: 'None' }],
            multiSelect: false
          }
        ],
        answers: {
          q1: '(Recommended) Create all sub-issues, Only P0（推荐）',
          q2: 'Custom (Recommended) freeform answer'
        }
      },
      execution: {
        phase: 'done',
        output: { storage: 'inline', raw: undefined, isError: false }
      },
      turnEnded: false
    }

    render(<AskUserQuestionCard view={view} />)
    await user.click(screen.getByRole('button', { name: /agent.askUserQuestion.title/ }))

    expect(screen.queryByText(/\(Recommended\)/)).not.toBeInTheDocument()
    expect(screen.getByText(/Create all sub-issues/)).toBeVisible()
    expect(screen.getByText(/Only P0/)).toBeVisible()
    expect(screen.getAllByRole('img', { name: 'agent.askUserQuestion.recommended' })).toHaveLength(2)

    await user.click(screen.getByRole('button', { name: 'agent.askUserQuestion.next' }))
    expect(screen.getByText('Custom (Recommended) freeform answer')).toBeVisible()
    expect(screen.queryByRole('img', { name: 'agent.askUserQuestion.recommended' })).not.toBeInTheDocument()
  })
})
