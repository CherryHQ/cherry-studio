import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type * as ReactI18next from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { TabRouteActiveContext, TabRouteReadyContext } from '@renderer/hooks/tab'
import { toast } from '@renderer/services/toast'
import { aiStreamAdmissionReasons } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import AskUserQuestionComposer, {
  type AskUserQuestionComposerRequest,
  createAskUserQuestionComposerOverride
} from '../AskUserQuestionComposer'

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, number>) => {
      if (key === 'agent.askUserQuestion.progress') return `${options?.current} of ${options?.total}`
      return (
        {
          'agent.askUserQuestion.close': 'Close',
          'agent.askUserQuestion.customPlaceholder': 'Enter your answer...',
          'agent.askUserQuestion.discuss': 'Discuss first',
          'agent.askUserQuestion.next': 'Next',
          'agent.askUserQuestion.previous': 'Previous',
          'agent.askUserQuestion.recommended': 'Recommended',
          'agent.askUserQuestion.skip': 'Skip',
          'agent.askUserQuestion.skipInterview': 'Skip interview and plan',
          'agent.askUserQuestion.submit': 'Submit'
        }[key] ?? key
      )
    }
  })
}))

const questions = [
  {
    question: 'Choose logger',
    header: 'Logger',
    options: [
      { label: 'Winston', description: 'Mature ecosystem' },
      { label: 'Pino', description: 'JSON native' }
    ],
    multiSelect: false
  },
  {
    question: 'Add context',
    header: 'Context',
    options: [{ label: 'Bunyan' }],
    multiSelect: false
  }
]

function makeRequest(
  requestQuestions: AskUserQuestionComposerRequest['input']['questions'] = questions
): AskUserQuestionComposerRequest {
  const part = {
    type: 'tool-AskUserQuestion',
    toolCallId: 'call-1',
    state: 'approval-requested',
    input: { questions: requestQuestions },
    approval: { id: 'approval-1' }
  } as unknown as CherryMessagePart

  return {
    messageId: 'message-1',
    toolCallId: 'call-1',
    approvalId: 'approval-1',
    input: { questions: requestQuestions },
    match: {
      part,
      state: 'approval-requested',
      toolCallId: 'call-1',
      messageId: 'message-1',
      approvalId: 'approval-1',
      input: { questions: requestQuestions }
    }
  }
}

describe('AskUserQuestionComposer', () => {
  it.each([
    ['Discuss first', 'discuss'],
    ['Skip interview and plan', 'skip-interview']
  ] as const)(
    'allows %s after the final single choice and keeps unsent note text out of the reply',
    async (label, action) => {
      const onRespond = vi.fn()
      const request = makeRequest()
      request.input.responseMode = 'native-request'
      request.input.interviewActions = ['discuss', 'skip-interview']
      render(<AskUserQuestionComposer request={request} onRespond={onRespond} />)
      fireEvent.change(screen.getByPlaceholderText('Enter your answer...'), { target: { value: 'draft for me' } })
      fireEvent.click(screen.getByText('Next'))
      fireEvent.click(screen.getByRole('button', { name: /Bunyan/ }))
      expect(onRespond).not.toHaveBeenCalled()
      fireEvent.change(screen.getByPlaceholderText('Enter your answer...'), { target: { value: 'more draft text' } })
      fireEvent.click(screen.getByRole('button', { name: label }))
      await waitFor(() =>
        expect(onRespond).toHaveBeenCalledWith({
          approved: true,
          match: request.match,
          updatedInput: {
            ...request.input,
            action,
            selections: [{ selected: [], freeform: true }, { selected: ['Bunyan'] }]
          }
        })
      )
    }
  )

  it('keeps option labels intact when a native request needs each selection', async () => {
    const onRespond = vi.fn()
    const request = makeRequest([
      { question: 'Choose', header: 'Choose', options: [{ label: 'A, B' }, { label: 'C' }], multiSelect: true }
    ])
    request.input.responseMode = 'native-request'
    render(<AskUserQuestionComposer request={request} onRespond={onRespond} />)
    expect(screen.queryByRole('button', { name: 'Skip interview and plan' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /A, B/ }))
    fireEvent.click(screen.getByText('C'))
    fireEvent.change(screen.getByPlaceholderText('Enter your answer...'), { target: { value: 'Keep both' } })
    fireEvent.click(screen.getByText('Submit'))
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith(
        expect.objectContaining({
          approved: true,
          updatedInput: expect.objectContaining({
            answers: { Choose: 'A, B, C' },
            selections: [{ selected: ['A, B', 'C'], notes: 'Keep both' }]
          })
        })
      )
    )
  })

  it('hides the custom answer input and submits exact option ids when allowCustomAnswer is false', async () => {
    const onRespond = vi.fn()
    const request = makeRequest([
      {
        id: 'interaction_1',
        question: 'Choose target',
        header: 'Question',
        allowCustomAnswer: false,
        options: [
          { id: 'opt-a', label: 'Same' },
          { id: 'opt-b', label: 'Same' }
        ],
        multiSelect: false
      }
    ])
    request.input.responseMode = 'native-request'
    render(<AskUserQuestionComposer request={request} onRespond={onRespond} />)
    expect(screen.queryByPlaceholderText('Enter your answer...')).not.toBeInTheDocument()
    const optionButtons = screen.getAllByRole('button', { name: /Same/ })
    expect(optionButtons).toHaveLength(2)
    fireEvent.click(optionButtons[1])
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith(
        expect.objectContaining({
          approved: true,
          updatedInput: expect.objectContaining({
            answers: { interaction_1: 'Same' },
            selections: [{ selected: ['opt-b'], notes: undefined }]
          })
        })
      )
    )
  })

  it('reviews ACP defaults without auto-submitting, then sends typed edited values', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn()
    const request = makeRequest([
      {
        id: 'enabled',
        question: 'Enabled',
        header: 'Enabled',
        options: [
          { id: 'true', label: 'true' },
          { id: 'false', label: 'false' }
        ],
        multiSelect: false
      },
      { id: 'count', question: 'Count', header: 'Count', options: [], multiSelect: false }
    ])
    request.input.elicitation = {
      agentName: 'Pi',
      message: 'Configure task',
      schema: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', default: false },
          count: { type: 'integer', minimum: 1, maximum: 5, default: 2 }
        },
        required: ['enabled', 'count']
      }
    }
    render(<AskUserQuestionComposer request={request} onRespond={onRespond} />)
    expect(screen.queryByText('Configure task')).not.toBeInTheDocument()
    expect(screen.queryByText('Pi')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /local_agents.elicitation_yes/ }))
    expect(onRespond).not.toHaveBeenCalled()
    expect(screen.getByText('Enabled *')).toBeInTheDocument()
    await user.click(screen.getAllByRole('button', { name: 'Next' })[0])
    const entry = screen.getByRole('textbox')
    expect(entry).toHaveValue('2')
    await user.clear(entry)
    await user.type(entry, '6')
    await user.click(screen.getAllByRole('button', { name: 'Submit' }).at(-1)!)
    expect(onRespond).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toBeInTheDocument()
    await user.clear(entry)
    await user.type(entry, '3')
    await user.click(screen.getAllByRole('button', { name: 'Submit' }).at(-1)!)
    expect(onRespond).toHaveBeenCalledWith(
      expect.objectContaining({
        approved: true,
        updatedInput: expect.objectContaining({ elicitationContent: { enabled: true, count: 3 } })
      })
    )
  })

  it.each(['decline', 'cancel'])('keeps ACP %s distinct from an empty submission', async (action) => {
    const user = userEvent.setup()
    const onRespond = vi.fn()
    const request = makeRequest()
    request.input.elicitation = {
      agentName: 'Pi',
      message: 'Configure task',
      schema: { type: 'object', properties: {} }
    }
    render(<AskUserQuestionComposer request={request} onRespond={onRespond} />)
    await user.click(
      screen.getByRole('button', { name: action === 'cancel' ? 'Close' : 'agent.toolPermission.button.deny' })
    )
    expect(onRespond).toHaveBeenCalledWith(
      expect.objectContaining({ approved: false, updatedInput: { elicitationAction: action } })
    )
  })

  it('keeps paired elicitation choice and _other input on one page without redundant preamble copy', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn()
    const request = makeRequest([
      {
        id: 'q0',
        question: 'Route link style?',
        header: 'Route link style?',
        options: [
          { id: 'relative', label: 'Relative' },
          { id: 'absolute', label: 'Absolute' }
        ],
        multiSelect: false
      },
      {
        id: 'q1',
        question: 'Included directories?',
        header: 'Included directories?',
        options: [
          { id: 'docs', label: 'docs' },
          { id: 'guides', label: 'guides' }
        ],
        multiSelect: true
      }
    ])
    request.input.elicitation = {
      agentName: 'Antigravity ACP Server',
      message: 'The agent has 2 questions.',
      schema: {
        type: 'object',
        properties: {
          q0: {
            type: 'string',
            title: 'Route link style?',
            oneOf: [
              { const: 'relative', title: 'Relative' },
              { const: 'absolute', title: 'Absolute' }
            ]
          },
          q0_other: {
            type: 'string',
            title: 'Other',
            description: 'Optional free-form answer to: Route link style?'
          },
          q1: {
            type: 'array',
            title: 'Included directories?',
            items: {
              anyOf: [
                { const: 'docs', title: 'docs' },
                { const: 'guides', title: 'guides' }
              ]
            }
          },
          q1_other: {
            type: 'string',
            title: 'Other',
            description: 'Optional free-form answer to: Included directories?'
          }
        }
      }
    }

    render(<AskUserQuestionComposer request={request} onRespond={onRespond} />)

    expect(screen.getByText('1 of 2')).toBeInTheDocument()
    expect(screen.queryByText('Antigravity ACP Server')).not.toBeInTheDocument()
    expect(screen.queryByText('The agent has 2 questions.')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Relative/ })).toBeInTheDocument()

    await user.type(screen.getByRole('textbox'), 'Use root-relative paths')
    await user.click(screen.getAllByRole('button', { name: 'Next' })[0])

    expect(screen.getByText('2 of 2')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /docs/ }))
    await user.type(screen.getByRole('textbox'), 'Also README')
    await user.click(screen.getAllByRole('button', { name: 'Submit' }).at(-1)!)

    expect(onRespond).toHaveBeenCalledWith(
      expect.objectContaining({
        approved: true,
        updatedInput: expect.objectContaining({
          answers: {
            q0: 'Use root-relative paths',
            q1: 'docs'
          },
          elicitationContent: {
            q0_other: 'Use root-relative paths',
            q1: ['docs'],
            q1_other: 'Also README'
          }
        })
      })
    )
  })

  // Unsubmitted answers are cached per approval id, so the harness must not leak
  // one test's draft into the next one.
  beforeEach(() => {
    MockCacheUtils.resetMocks()
  })

  it('preserves the full option description, including line breaks and a long unbroken token', () => {
    const description = `Use the existing logger.\n${'x'.repeat(2000)}`
    render(
      <AskUserQuestionComposer
        request={makeRequest([
          {
            ...questions[0],
            options: [{ label: 'Winston', description }, { label: 'Pino' }]
          }
        ])}
        onRespond={vi.fn()}
      />
    )

    const winston = screen.getByRole('button', { name: /Winston/ })
    expect(
      within(winston).getByText((_, element) => element?.textContent === description && element.children.length === 0)
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Pino$/ })).toBeInTheDocument()
  })

  it('advances the pending question with a numbered shortcut from the focused conversation tab', async () => {
    const user = userEvent.setup()
    const override = createAskUserQuestionComposerOverride({ request: makeRequest(), onRespond: vi.fn() })
    const { unmount } = render(
      <>
        <button type="button">Question conversation</button>
        {override.render({})}
      </>
    )
    const tab = screen.getByRole('button', { name: 'Question conversation' })
    await user.click(tab)
    expect(screen.getByRole('heading', { name: 'Choose logger' })).toBeVisible()
    await user.keyboard('{Alt>}[Digit2]{/Alt}')
    expect(screen.getByRole('heading', { name: 'Add context' })).toBeVisible()
    expect(tab).toHaveFocus()

    await user.click(screen.getByRole('button', { name: 'Previous' }))
    expect(screen.getByRole('button', { name: /Pino/, pressed: true })).toBeVisible()

    await user.click(screen.getByRole('textbox'))
    await user.keyboard('{Alt>}[Digit1]{/Alt}')
    expect(screen.getByRole('heading', { name: 'Choose logger' })).toBeVisible()

    const option = screen.getByRole('button', { name: /Winston/ })
    option.focus()
    fireEvent.keyDown(option, { altKey: true, code: 'Digit1', isComposing: true })
    expect(screen.getByRole('heading', { name: 'Choose logger' })).toBeVisible()
    await user.keyboard('{Alt>}[Digit1]{/Alt}')
    expect(screen.getByRole('heading', { name: 'Add context' })).toBeVisible()

    unmount()
    expect(fireEvent.keyDown(document.body, { altKey: true, code: 'Digit1' })).toBe(true)
  })

  it('leaves textboxes and other decisions alone and consumes only matching numbers', () => {
    const override = createAskUserQuestionComposerOverride({ request: makeRequest(), onRespond: vi.fn() })
    render(
      <>
        <div role="textbox" aria-label="Editor" />
        <div data-composer-decision="">
          <button type="button">Other decision</button>
        </div>
        {override.render({})}
      </>
    )
    const shortcut = { altKey: true, code: 'Digit1' }
    expect(fireEvent.keyDown(screen.getByText('Other decision'), shortcut)).toBe(true)
    expect(fireEvent.keyDown(screen.getByRole('textbox', { name: 'Editor' }), shortcut)).toBe(true)
    expect(fireEvent.keyDown(document.body, { ...shortcut, code: 'Digit9' })).toBe(true)
    expect(fireEvent.keyDown(document.body, shortcut)).toBe(false)
    expect(screen.getByRole('heading', { name: 'Add context' })).toBeVisible()
  })

  it('routes numbers to the focused delegated question without answering the main question', () => {
    const main = createAskUserQuestionComposerOverride({ request: makeRequest(), onRespond: vi.fn() })
    const delegated = vi.fn()
    render(
      <>
        {main.render({})}
        <AskUserQuestionComposer
          request={makeRequest([{ ...questions[0], question: 'Delegated', options: [{ label: 'Local' }] }])}
          onRespond={delegated}
        />
      </>
    )
    const local = screen.getByRole('button', { name: /Local/ })
    local.focus()
    fireEvent.keyDown(local, { altKey: true, code: 'Digit2' })
    expect(screen.getByRole('heading', { name: 'Choose logger' })).toBeVisible()
    fireEvent.keyDown(local, { altKey: true, code: 'Digit1' })
    expect(delegated).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('heading', { name: 'Choose logger' })).toBeVisible()
  })

  it('waits for an active and ready conversation before handling numbers', () => {
    const main = createAskUserQuestionComposerOverride({ request: makeRequest(), onRespond: vi.fn() })
    const view = (active: boolean, ready: boolean) => (
      <TabRouteActiveContext value={active}>
        <TabRouteReadyContext value={ready}>{main.render({})}</TabRouteReadyContext>
      </TabRouteActiveContext>
    )
    const { rerender } = render(view(false, true))
    const shortcut = { altKey: true, code: 'Digit1' }
    expect(fireEvent.keyDown(document.body, shortcut)).toBe(true)
    rerender(view(true, false))
    expect(fireEvent.keyDown(document.body, shortcut)).toBe(true)
    rerender(view(true, true))
    fireEvent.keyDown(document.body, shortcut)
    expect(screen.getByRole('heading', { name: 'Add context' })).toBeVisible()
  })

  it('keeps Space and Enter toggling a multi-select option without submitting', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(
      <AskUserQuestionComposer request={makeRequest([{ ...questions[0], multiSelect: true }])} onRespond={onRespond} />
    )

    const row = screen.getByRole('button', { name: /Winston/ })
    row.focus()
    expect(row).toHaveFocus()
    expect(row).toHaveAttribute('aria-pressed', 'false')
    await user.keyboard(' ')
    expect(row).toHaveAttribute('aria-pressed', 'true')
    expect(onRespond).not.toHaveBeenCalled()
    await user.keyboard('{Enter}')
    expect(row).toHaveAttribute('aria-pressed', 'false')
    expect(onRespond).not.toHaveBeenCalled()

    await user.keyboard(' ')
    await user.click(screen.getByText('Submit'))
    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(onRespond).toHaveBeenCalledWith(
      expect.objectContaining({
        approved: true,
        updatedInput: expect.objectContaining({ answers: { 'Choose logger': 'Winston' } })
      })
    )
  })

  it('keeps the answer available when collapsing the question and restores the question', () => {
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={vi.fn()} />)
    const field = screen.getByRole('textbox')
    fireEvent.change(field, { target: { value: 'keep this answer' } })
    fireEvent.click(screen.getByRole('button', { name: 'common.collapse' }))
    expect(screen.queryByRole('heading', { name: 'Choose logger' })).toBeNull()
    expect(field).toHaveValue('keep this answer')
    fireEvent.click(screen.getByRole('button', { name: 'common.expand' }))
    expect(screen.getByRole('heading', { name: 'Choose logger' })).toBeVisible()
  })

  it('subtracts the root computed padding from the stage height budget', () => {
    const resizeObserver = globalThis.ResizeObserver
    vi.stubGlobal('ResizeObserver', undefined)
    try {
      const stage = document.createElement('div')
      stage.setAttribute('data-composer-stage', '')
      Object.defineProperty(stage, 'clientHeight', { value: 512, configurable: true })
      document.body.appendChild(stage)
      const { container } = render(<AskUserQuestionComposer request={makeRequest()} onRespond={vi.fn()} />, {
        container: stage
      })

      const root = container.firstElementChild as HTMLElement
      root.style.paddingBottom = '18px'
      fireEvent.resize(window)

      const card = screen
        .getByRole('heading', { name: 'Choose logger' })
        .closest<HTMLElement>('[data-composer-decision]')!
      // Root padding shares the stage budget with the card, keeping the heading inside the stage.
      expect(card.style.maxHeight).toBe('494px')
    } finally {
      vi.stubGlobal('ResizeObserver', resizeObserver)
    }
  })

  it('limits the panel to the viewport when there is no measurable stage', () => {
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={vi.fn()} />)

    const card = screen
      .getByRole('heading', { name: 'Choose logger' })
      .closest<HTMLElement>('[data-composer-decision]')!
    expect(card.style.maxHeight).toBe('75vh')
  })

  it('auto advances after option selection and submits a custom input as an answer option', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={onRespond} />)

    fireEvent.click(screen.getByRole('button', { name: /Winston/ }))

    expect(screen.getByText('Add context')).toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText('Enter your answer...'), {
      target: { value: 'Use JSON logs' }
    })
    fireEvent.click(screen.getByText('Submit'))

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(onRespond).toHaveBeenCalledWith({
      match: makeRequest().match,
      approved: true,
      updatedInput: {
        questions,
        answers: {
          'Choose logger': 'Winston',
          'Add context': 'Use JSON logs'
        }
      }
    })
  })

  it('preserves selected options when navigating back after auto advance', () => {
    const onRespond = vi.fn()
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={onRespond} />)

    const winston = screen.getByRole('button', { name: /Winston/ })
    fireEvent.click(winston)

    expect(screen.getByText('Add context')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(screen.getByRole('button', { name: /Winston/ })).toHaveAttribute('aria-pressed', 'true')
    expect(onRespond).not.toHaveBeenCalled()
  })

  it.each([1, 2])('dismisses the request after skipping all %i questions', async (questionCount) => {
    const user = userEvent.setup()
    const request = makeRequest(questions.slice(0, questionCount))
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<AskUserQuestionComposer request={request} onRespond={onRespond} />)

    for (const question of request.input.questions) {
      expect(screen.getByRole('heading', { name: question.question })).toBeInTheDocument()
      expect(onRespond).not.toHaveBeenCalled()
      await user.click(screen.getByRole('button', { name: 'Skip' }))
    }

    expect(onRespond).toHaveBeenCalledExactlyOnceWith({ match: request.match, approved: false })
    expect(screen.getByRole('button', { name: 'Skip' })).toBeDisabled()
  })

  it('submits the final selected option when earlier questions were skipped', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={onRespond} />)

    fireEvent.click(screen.getByText('Skip'))
    expect(screen.getByText('Add context')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Bunyan/ }))

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(onRespond).toHaveBeenCalledWith({
      match: makeRequest().match,
      approved: true,
      updatedInput: {
        questions,
        answers: {
          'Add context': 'Bunyan'
        }
      }
    })
  })

  it('restores unsubmitted answers after a remount', () => {
    const view = render(<AskUserQuestionComposer request={makeRequest()} onRespond={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: /Winston/ }))
    fireEvent.change(screen.getByPlaceholderText('Enter your answer...'), { target: { value: 'Use JSON logs' } })

    view.unmount()
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={vi.fn()} />)

    expect(screen.getByText('Add context')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Enter your answer...')).toHaveValue('Use JSON logs')
    expect(screen.getByRole('button', { name: /Bunyan/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(screen.getByRole('button', { name: /Winston/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('keeps the cached answers after a successful approval so a remount before terminal persistence restores them', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const view = render(<AskUserQuestionComposer request={makeRequest()} onRespond={onRespond} />)

    fireEvent.click(screen.getByRole('button', { name: /Winston/ }))
    fireEvent.click(screen.getByRole('button', { name: /Bunyan/ }))
    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))

    // The dispatch ack does not mean the approval turn is durably persisted yet,
    // so the draft must survive a fast session switch and remount.
    view.unmount()
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={vi.fn()} />)

    expect(screen.getByText('Add context')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Bunyan/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('keeps the draft after a dismissal ack until the persisted decision is observed', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const view = render(<AskUserQuestionComposer request={makeRequest()} onRespond={onRespond} />)

    await user.click(screen.getByRole('button', { name: /Winston/ }))
    await user.type(screen.getByPlaceholderText('Enter your answer...'), 'Keep my context')
    await user.click(screen.getByRole('button', { name: 'Close' }))
    view.unmount()
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={vi.fn()} />)

    expect(screen.getByPlaceholderText('Enter your answer...')).toHaveValue('Keep my context')
    await user.click(screen.getByRole('button', { name: 'Previous' }))
    expect(screen.getByRole('button', { name: /Winston/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('keeps the cached answers when the response fails and restores them on the next mount', async () => {
    const onRespond = vi.fn().mockRejectedValue(new Error('transport down'))
    const view = render(<AskUserQuestionComposer request={makeRequest()} onRespond={onRespond} />)

    fireEvent.click(screen.getByRole('button', { name: /Winston/ }))
    fireEvent.click(screen.getByRole('button', { name: /Bunyan/ }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('agent.toolPermission.error.sendFailed'))

    view.unmount()
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={vi.fn().mockResolvedValue(undefined)} />)

    expect(screen.getByRole('button', { name: /Bunyan/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('uses an auto-growing textarea so a long answer wraps instead of scrolling sideways', () => {
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={vi.fn()} />)

    const field = screen.getByPlaceholderText('Enter your answer...')

    // A single-line input cannot wrap its value; the textarea primitive supplies the
    // auto-grow (`field-sizing-content`) and this keeps the drag handle off the field.
    expect(field.tagName).toBe('TEXTAREA')
    expect(field).toHaveAttribute('rows', '1')
    expect(field).toHaveClass('resize-none')
  })

  it('keeps Shift+Enter inside the field and lets Enter advance', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn()
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={onRespond} />)

    const field = screen.getByPlaceholderText('Enter your answer...')
    await user.click(field)
    await user.keyboard('first line{Shift>}{Enter}{/Shift}second line')

    expect(field).toHaveValue('first line\nsecond line')
    expect(onRespond).not.toHaveBeenCalled()

    await user.keyboard('{Enter}')

    expect(screen.getByText('Add context')).toBeInTheDocument()
    expect(onRespond).not.toHaveBeenCalled()
  })

  it('disables controls while the final response is submitting', async () => {
    const onRespond = vi.fn(() => new Promise<void>(() => undefined))
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={onRespond} />)

    fireEvent.click(screen.getByRole('button', { name: /Winston/ }))
    fireEvent.click(screen.getByRole('button', { name: /Bunyan/ }))

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: /Bunyan/ })).toBeDisabled())
  })

  it('sends a selected option and the typed note together instead of dropping the option', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={onRespond} />)

    fireEvent.click(screen.getByRole('button', { name: /Winston/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    fireEvent.change(screen.getByPlaceholderText('Enter your answer...'), { target: { value: 'Use JSON logs' } })
    // A typed note on a non-final question only advances — the label must not promise a submit.
    // Matched by text: the pagination control also carries a "Next" aria-label.
    expect(screen.getByText('Next')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Next'))
    expect(screen.getByText('Add context')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Bunyan/ }))

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(onRespond).toHaveBeenCalledWith({
      match: makeRequest().match,
      approved: true,
      updatedInput: {
        questions,
        answers: {
          'Choose logger': 'Winston',
          'Add context': 'Bunyan'
        },
        annotations: {
          'Choose logger': { notes: 'Use JSON logs' }
        }
      }
    })
  })

  it('keeps typed text as the answer for a question without a selection', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={onRespond} />)

    fireEvent.click(screen.getByText('Skip'))
    fireEvent.change(screen.getByPlaceholderText('Enter your answer...'), { target: { value: 'Use JSON logs' } })
    fireEvent.click(screen.getByText('Submit'))

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(onRespond).toHaveBeenCalledWith({
      match: makeRequest().match,
      approved: true,
      updatedInput: {
        questions,
        answers: {
          'Add context': 'Use JSON logs'
        }
      }
    })
  })

  it('lets a single-select option be toggled off so the typed text can replace it', () => {
    const onRespond = vi.fn()
    render(<AskUserQuestionComposer request={makeRequest()} onRespond={onRespond} />)

    fireEvent.click(screen.getByRole('button', { name: /Winston/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(screen.getByRole('button', { name: /Winston/ })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByRole('button', { name: /Winston/ }))

    expect(screen.getByRole('heading', { name: 'Choose logger' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Winston/ })).toHaveAttribute('aria-pressed', 'false')
    expect(onRespond).not.toHaveBeenCalled()
  })

  it('switches Skip to Next when multi-select options are selected on a non-final question and submits them', async () => {
    const user = userEvent.setup()
    const multiSelectQuestions = [{ ...questions[0], multiSelect: true }, questions[1]]
    const request = makeRequest(multiSelectQuestions)
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<AskUserQuestionComposer request={request} onRespond={onRespond} />)

    expect(screen.getByRole('button', { name: 'Skip' })).toBeInTheDocument()
    expect(screen.queryByText('Next')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Winston/ }))
    await user.click(screen.getByRole('button', { name: /Pino/ }))

    // Matched by text: the header pagination control also carries a "Next" aria-label.
    expect(screen.getByText('Next')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Skip' })).not.toBeInTheDocument()
    expect(onRespond).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: /Winston/ }))
    await user.click(screen.getByRole('button', { name: /Pino/ }))
    expect(screen.getByRole('button', { name: 'Skip' })).toBeInTheDocument()
    expect(screen.queryByText('Next')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Winston/ }))
    await user.click(screen.getByRole('button', { name: /Pino/ }))
    await user.click(screen.getByText('Next'))

    expect(screen.getByRole('heading', { name: 'Add context' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Bunyan/ }))

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(onRespond).toHaveBeenCalledWith({
      match: request.match,
      approved: true,
      updatedInput: {
        questions: multiSelectQuestions,
        answers: {
          'Choose logger': 'Winston, Pino',
          'Add context': 'Bunyan'
        }
      }
    })
  })

  it('groups Deny next to Submit on the right for elicitation forms and omits empty option lists', () => {
    const request = makeRequest([
      {
        question: 'Confirm environment override',
        header: 'Override',
        options: [],
        multiSelect: false
      }
    ])
    request.input.elicitation = {
      agentName: 'Pi',
      message: 'Confirm environment override',
      schema: {
        type: 'object',
        properties: {
          env: { type: 'string', title: 'Environment' }
        }
      }
    }

    const { container } = render(<AskUserQuestionComposer request={request} onRespond={vi.fn()} />)

    expect(container.querySelector('.min-h-24')).not.toBeInTheDocument()
    expect(screen.getByPlaceholderText('Enter your answer...')).toBeInTheDocument()

    const denyButton = screen.getByRole('button', { name: 'agent.toolPermission.button.deny' })
    const submitButton = screen.getByRole('button', { name: 'Submit' })
    expect(denyButton.parentElement).toBe(submitButton.parentElement)
    expect(denyButton.parentElement).toHaveClass('ml-auto')
    expect(denyButton.compareDocumentPosition(submitButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(denyButton).toHaveAttribute('variant', 'outline')
  })

  it('right-aligns Grok interviewActions, keeps long option labels unwrapped cleanly, and avoids solid emphasis when Submit is disabled', () => {
    const longOptionLabel =
      'Use full workspace sandbox isolation with strict domain allowlisting and explicit confirmation prompts'
    const request = makeRequest([
      {
        question: 'Select execution policy',
        header: 'Policy',
        options: [
          { label: longOptionLabel, description: 'Long policy option description' },
          { label: 'Ask before running', description: 'Prompt for every command' }
        ],
        multiSelect: false
      }
    ])
    request.input.responseMode = 'native-request'
    request.input.interviewActions = ['discuss', 'skip-interview']

    render(<AskUserQuestionComposer request={request} onRespond={vi.fn()} />)

    const optionLabel = screen.getByText(longOptionLabel)
    expect(optionLabel).toHaveClass('whitespace-pre-wrap')
    expect(optionLabel).not.toHaveClass('truncate')

    const submitButton = screen.getByRole('button', { name: 'Submit' })
    expect(submitButton).toBeDisabled()
    expect(submitButton).toHaveAttribute('variant', 'ghost')
    expect(submitButton).not.toHaveAttribute('variant', 'emphasis')
    expect(within(submitButton).queryByText('Enter')).not.toBeInTheDocument()

    const interviewBar = screen.getByTestId('ask-user-question-interview-actions')
    expect(interviewBar).toHaveClass('justify-end')
    const interviewButtons = within(interviewBar).getAllByRole('button')
    expect(interviewButtons.map((button) => button.textContent?.trim())).toEqual([
      'Discuss first',
      'Skip interview and plan'
    ])
    for (const button of interviewButtons) {
      expect(button).toHaveAttribute('variant', 'outline')
    }
  })

  it('renders leading, trailing, localized, and explicit recommended options with a trailing icon while preserving raw wire labels', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const antigravityRaw = '(Recommended) 创建父 Issue + 全部 9 个新建 Sub-issue'
    const claudeRaw = 'Use PostgreSQL (Recommended)'
    const chineseRaw = '只创建 P0/P1（推荐）'
    const request = makeRequest([
      {
        question: 'Select scope',
        header: 'Scope',
        options: [
          { label: antigravityRaw },
          { label: claudeRaw },
          { label: chineseRaw },
          { label: 'Structured recommended', recommended: true },
          { label: 'Plain option' }
        ],
        multiSelect: false
      }
    ])
    request.input.responseMode = 'native-request'

    render(<AskUserQuestionComposer request={request} onRespond={onRespond} />)

    const antigravityButton = screen.getByRole('button', { name: /创建父 Issue \+ 全部 9 个新建 Sub-issue/ })
    expect(within(antigravityButton).queryByText(/\(Recommended\)/)).not.toBeInTheDocument()
    const antigravityIcon = within(antigravityButton).getByRole('img', { name: 'Recommended' })
    const antigravityLabelContainer = antigravityIcon.parentElement!
    expect(antigravityLabelContainer.textContent).toBe('创建父 Issue + 全部 9 个新建 Sub-issue')
    expect(antigravityLabelContainer.lastElementChild).toBe(antigravityIcon)

    const claudeButton = screen.getByRole('button', { name: /Use PostgreSQL/ })
    expect(within(claudeButton).queryByText(/\(Recommended\)/)).not.toBeInTheDocument()
    expect(within(claudeButton).getByRole('img', { name: 'Recommended' })).toBeInTheDocument()

    const chineseButton = screen.getByRole('button', { name: /只创建 P0\/P1/ })
    expect(within(chineseButton).queryByText(/推荐/)).not.toBeInTheDocument()
    expect(within(chineseButton).getByRole('img', { name: 'Recommended' })).toBeInTheDocument()

    const structuredButton = screen.getByRole('button', { name: /Structured recommended/ })
    expect(within(structuredButton).getByRole('img', { name: 'Recommended' })).toBeInTheDocument()

    const plainButton = screen.getByRole('button', { name: /Plain option/ })
    expect(within(plainButton).queryByRole('img', { name: 'Recommended' })).not.toBeInTheDocument()

    fireEvent.click(antigravityButton)

    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith(
        expect.objectContaining({
          approved: true,
          updatedInput: expect.objectContaining({
            answers: { 'Select scope': antigravityRaw },
            selections: [{ selected: [antigravityRaw], notes: undefined }]
          })
        })
      )
    )
  })

  it('shows provider disabled warning instead of generic sendFailed error when response fails with PROVIDER_DISABLED', async () => {
    const warningSpy = vi.spyOn(toast, 'warning').mockImplementation(() => '')
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '')
    const onRespond = vi.fn().mockRejectedValueOnce(
      new IpcError(aiErrorCodes.AI_STREAM_ADMISSION_REJECTED, aiStreamAdmissionReasons.PROVIDER_DISABLED, {
        reason: aiStreamAdmissionReasons.PROVIDER_DISABLED,
        providerId: 'openai',
        modelId: 'openai::gpt-4o'
      })
    )

    const request = makeRequest([
      {
        question: 'Choose logger',
        header: 'Logger',
        options: [{ label: 'Winston' }],
        multiSelect: false
      }
    ])

    try {
      render(<AskUserQuestionComposer request={request} onRespond={onRespond} />)
      fireEvent.click(screen.getByRole('button', { name: /Winston/ }))

      await waitFor(() => {
        expect(warningSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            title: 'error.provider_disabled',
            description: 'gpt-4o',
            action: expect.objectContaining({ label: 'toast.error.configure' })
          })
        )
      })
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      warningSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it('switches between Skip and Next for multi-question elicitation forms and triggers the displayed Enter shortcut', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const request = makeRequest([
      {
        id: 'q0',
        question: 'Route link style?',
        header: 'Route link style?',
        options: [
          { id: 'relative', label: 'Relative' },
          { id: 'absolute', label: 'Absolute' }
        ],
        multiSelect: false
      },
      {
        id: 'q1',
        question: 'Included directories?',
        header: 'Included directories?',
        options: [
          { id: 'docs', label: 'docs' },
          { id: 'guides', label: 'guides' }
        ],
        multiSelect: false
      }
    ])
    request.input.elicitation = {
      agentName: 'Antigravity ACP Server',
      message: 'The agent has 2 questions.',
      schema: {
        type: 'object',
        properties: {
          q0: {
            type: 'string',
            title: 'Route link style?',
            oneOf: [
              { const: 'relative', title: 'Relative' },
              { const: 'absolute', title: 'Absolute' }
            ]
          },
          q0_other: {
            type: 'string',
            title: 'Other'
          },
          q1: {
            type: 'string',
            title: 'Included directories?',
            oneOf: [
              { const: 'docs', title: 'docs' },
              { const: 'guides', title: 'guides' }
            ]
          },
          q1_other: {
            type: 'string',
            title: 'Other'
          }
        }
      }
    }

    const override = createAskUserQuestionComposerOverride({ request, onRespond })
    render(
      <>
        <button type="button" data-tab-id="tab-1" data-active="true">
          Active conversation
        </button>
        {override.render({})}
      </>
    )

    const skipButton = screen.getByRole('button', { name: 'Skip' })
    expect(skipButton).toHaveAttribute('variant', 'ghost')
    expect(within(skipButton).getByText('Enter')).toBeInTheDocument()
    expect(screen.queryByText('Next')).not.toBeInTheDocument()

    await user.keyboard('{Alt>}[Digit1]{/Alt}')
    const nextButton = screen.getAllByRole('button', { name: 'Next' }).at(-1)!
    expect(nextButton).toHaveAttribute('variant', 'emphasis')
    expect(within(nextButton).getByText('Enter')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Skip' })).not.toBeInTheDocument()

    await user.keyboard('{Alt>}[Digit1]{/Alt}')
    expect(screen.getByRole('button', { name: 'Skip' })).toHaveAttribute('variant', 'ghost')

    await user.keyboard('{Alt>}[Digit1]{/Alt}')
    await user.keyboard('{Enter}')
    expect(screen.getByText('2 of 2')).toBeInTheDocument()

    const submitButton = screen.getAllByRole('button', { name: 'Submit' }).at(-1)!
    expect(submitButton).toHaveAttribute('variant', 'emphasis')
    expect(within(submitButton).getByText('Enter')).toBeInTheDocument()

    const field = screen.getByRole('textbox')
    await user.click(field)
    await user.keyboard('line one{Shift>}{Enter}{/Shift}line two')
    expect(field).toHaveValue('line one\nline two')
    expect(onRespond).not.toHaveBeenCalled()

    fireEvent.keyDown(field, { key: 'Enter', isComposing: true })
    expect(onRespond).not.toHaveBeenCalled()

    await user.keyboard('{Enter}')
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith(
        expect.objectContaining({
          approved: true,
          updatedInput: expect.objectContaining({
            elicitationContent: {
              q0: 'relative',
              q1_other: 'line one\nline two'
            }
          })
        })
      )
    )
  })

  it('keeps Enter scoped to the active question composer without triggering disabled Submit or delegated cards', async () => {
    const user = userEvent.setup()
    const mainRespond = vi.fn().mockResolvedValue(undefined)
    const delegatedRespond = vi.fn().mockResolvedValue(undefined)
    const mainOverride = createAskUserQuestionComposerOverride({ request: makeRequest(), onRespond: mainRespond })

    const { rerender } = render(
      <>
        <button type="button" data-tab-id="tab-1" data-active="true">
          Active conversation
        </button>
        {mainOverride.render({})}
        <AskUserQuestionComposer
          request={makeRequest([{ ...questions[0], question: 'Delegated question', options: [{ label: 'Local' }] }])}
          onRespond={delegatedRespond}
        />
      </>
    )

    fireEvent.keyDown(document.body, { key: 'Enter' })
    expect(screen.getByRole('heading', { name: 'Add context' })).toBeVisible()
    expect(delegatedRespond).not.toHaveBeenCalled()

    const interviewRequest = makeRequest([questions[0]])
    interviewRequest.input.responseMode = 'native-request'
    interviewRequest.input.interviewActions = ['discuss', 'skip-interview']
    const interviewOverride = createAskUserQuestionComposerOverride({
      request: interviewRequest,
      onRespond: mainRespond
    })
    rerender(interviewOverride.render({}))

    const disabledSubmit = screen.getByRole('button', { name: 'Submit' })
    expect(disabledSubmit).toBeDisabled()
    expect(within(disabledSubmit).queryByText('Enter')).not.toBeInTheDocument()
    await user.keyboard('{Enter}')
    expect(mainRespond).not.toHaveBeenCalled()
  })
})
