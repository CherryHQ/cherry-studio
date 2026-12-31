import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import type { NewUserGuideChoice, NewUserGuideStepChoice, NewUserGuideView } from '@shared/ai/newUserGuide'
import type { CherryUIMessage } from '@shared/data/types/message'

import { NewUserGuideChoices } from '../components/NewUserGuideChoices'
import { useNewUserGuide } from '../useNewUserGuide'

const ipc = vi.hoisted(() => ({
  request: vi.fn<(route: string, input?: unknown) => Promise<unknown>>(),
  listeners: new Set<(event: { sessionId: string }) => void>()
}))
vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: ipc.request,
    on: (_event: string, listener: (event: { sessionId: string }) => void) => {
      ipc.listeners.add(listener)
      return () => ipc.listeners.delete(listener)
    }
  }
}))

const SESSION_ID = 'session-1'
const TOPIC_ID = 'agent-session:session-1'
const SKILL = { name: 'File tasks', filename: 'cherry-file-tasks', builtinRole: 'assistant' }
const TIDY_TEXT = 'Use the cherry-file-tasks skill. Tidy up.'
const RENAME_TEXT = 'Use the cherry-file-tasks skill. Rename.'
const TASKS = ['tidy', 'rename', 'look_around'] as const

const line = (id: string, role: 'user' | 'assistant', text: string): CherryUIMessage => ({
  id,
  role,
  parts: [{ type: 'text', text }],
  metadata: { guideLine: true }
})

/** Main's side of the guide: it stores the lines and says which choices follow. */
let view: NewUserGuideView
let stored: CherryUIMessage[]
let publish: () => void

const show = (phase: NewUserGuideView['phase'], choices: readonly NewUserGuideChoice[]) => {
  view = { ...view, phase, step: view.step + 1, choices: choices.map((id) => ({ id, label: id })) }
}

const answer = (choice: NewUserGuideStepChoice): void => {
  if (choice === 'dismiss' || choice === 'leave') return show('ended', [])
  stored = [
    ...stored,
    line(`${choice}-${stored.length}`, 'user', choice),
    line(`reply-${stored.length}`, 'assistant', `Reply to ${choice}`)
  ]
  if (choice === 'look_around') return show('ended', [])
  show('talking', choice === 'something_else' ? TASKS : ['something_else'])
}

const sendMessage = vi.fn<(message: { text: string }) => Promise<void>>()
const prefills = vi.fn()

function Conversation({ isRunning = false, sessionId = SESSION_ID }: { isRunning?: boolean; sessionId?: string }) {
  const [messages, setMessages] = useState(stored)
  publish = () => {
    setMessages(stored)
    for (const listener of ipc.listeners) listener({ sessionId })
  }
  const guide = useNewUserGuide({ sessionId, messages, isRunning, sendMessage })
  return (
    <>
      <ol aria-label="Messages">
        {(guide?.messages ?? messages).map(({ id, parts }) => (
          <li key={id}>{parts.map((part) => (part.type === 'text' ? part.text : ''))}</li>
        ))}
      </ol>
      {guide && <NewUserGuideChoices guide={guide} />}
    </>
  )
}

const lines = () =>
  within(screen.getByRole('list', { name: 'Messages' }))
    .queryAllByRole('listitem')
    .map((item) => item.textContent)
const choice = (name: string) => screen.findByRole('button', { name }, { timeout: 3000 })
const calls = (route: string) => ipc.request.mock.calls.filter(([name]) => name === route)

describe('useNewUserGuide', () => {
  let stopListening: () => void

  beforeEach(async () => {
    await i18n.changeLanguage('en-US')
    view = { phase: 'pending', step: 1, choices: [], drafts: {}, skill: SKILL, isTaskSent: false }
    stored = []
    ipc.listeners.clear()
    sendMessage.mockReset().mockResolvedValue(undefined)
    prefills.mockReset()
    stopListening = EventEmitter.on(EVENT_NAMES.PREFILL_COMPOSER, prefills)
    ipc.request.mockReset().mockImplementation(async (route, input) => {
      switch (route) {
        case 'ai.agent.guide.get':
          return view
        case 'ai.agent.guide.greet':
          stored = [line('greeting', 'assistant', 'Hi')]
          view = { ...view, drafts: { tidy: 'Tidy up.', rename: 'Rename.' } }
          show('talking', TASKS)
          publish()
          return view
        case 'ai.agent.guide.choose': {
          const request = input as { step: number; choice: NewUserGuideStepChoice }
          if (request.step !== view.step) return false
          answer(request.choice)
          publish()
          return true
        }
        default:
          return undefined
      }
    })
  })

  afterEach(() => stopListening())

  it('types before the greeting appears, then offers the choices once (AC1, AC2)', async () => {
    render(<Conversation />)

    expect(await screen.findByRole('status')).toHaveTextContent('Typing')
    expect(lines()).toEqual([])
    expect(screen.queryByRole('group')).not.toBeInTheDocument()

    await choice('tidy')
    expect(lines()).toEqual(['Hi'])
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(calls('ai.agent.guide.greet')).toHaveLength(1)
  })

  it('answers a task, fills the composer and sends nothing (AC2, AC3)', async () => {
    const user = userEvent.setup()
    render(<Conversation />)
    await user.click(await choice('tidy'))

    expect(lines()).toEqual(['Hi', 'tidy'])
    expect(screen.getByRole('status')).toBeInTheDocument()

    await choice('something_else')
    expect(lines()).toEqual(['Hi', 'tidy', 'Reply to tidy'])
    expect(prefills).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        topicId: TOPIC_ID,
        text: TIDY_TEXT,
        ownTexts: [TIDY_TEXT, RENAME_TEXT],
        focus: true,
        tokens: [expect.objectContaining({ id: 'skill:cherry-file-tasks', payload: SKILL, index: 0, textOffset: 0 })]
      })
    )
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('only clears an untouched guide text when the user wants something else or looks around (AC3)', async () => {
    const user = userEvent.setup()
    render(<Conversation />)
    await user.click(await choice('tidy'))
    await user.click(await choice('something_else'))
    await user.click(await choice('look_around'))

    await waitFor(() => expect(prefills).toHaveBeenCalledTimes(3))
    for (const [request] of prefills.mock.calls.slice(1))
      expect(request).toMatchObject({ text: '', onlyOwn: true, ownTexts: [TIDY_TEXT, RENAME_TEXT] })
    await waitFor(() => expect(screen.queryByRole('group')).not.toBeInTheDocument())
  })

  it('leaves the composer alone when another window has already answered the step', async () => {
    const user = userEvent.setup()
    render(<Conversation />)
    const tidy = await choice('tidy')
    show('ended', [])
    await user.click(tidy)

    await waitFor(() => expect(screen.queryByRole('group')).not.toBeInTheDocument(), { timeout: 3000 })
    expect(prefills).not.toHaveBeenCalled()
  })

  it('removes the choices with × (AC4)', async () => {
    const user = userEvent.setup()
    render(<Conversation />)
    await choice('tidy')
    await user.click(screen.getByRole('button', { name: 'Close' }))

    await waitFor(() => expect(screen.queryByRole('group')).not.toBeInTheDocument())
    expect(lines()).toEqual(['Hi'])
  })

  it('moves the focus to the next choices when a choice was made with the keyboard (AC14)', async () => {
    const user = userEvent.setup()
    render(<Conversation />)
    ;(await choice('tidy')).focus()
    // The list hides a row that moved until it is measured, so the first attempt to focus the button does nothing.
    const { focus } = HTMLElement.prototype
    let isRowHidden = true
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement) {
      if (isRowHidden && this.textContent === 'something_else') isRowHidden = false
      else focus.call(this)
    })
    await user.keyboard('{Enter}')

    const next = await choice('something_else')
    await waitFor(() => expect(next).toHaveFocus())
    expect(isRowHidden).toBe(false)
    focusSpy.mockRestore()
    expect(prefills).toHaveBeenCalledWith(expect.objectContaining({ focus: false }))
  })

  it('leaves the focus in the composer when no choice follows one made with the keyboard (AC14)', async () => {
    const user = userEvent.setup()
    const main = ipc.request.getMockImplementation()!
    ipc.request.mockImplementation(async (route, input) => {
      const result = await main(route, input)
      if (route === 'ai.agent.guide.choose') view = { ...view, choices: [] }
      return result
    })
    render(
      <>
        <Conversation />
        <textarea aria-label="Composer" />
      </>
    )
    ;(await choice('tidy')).focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(prefills).toHaveBeenCalledWith(expect.objectContaining({ focus: true })), {
      timeout: 3000
    })

    // The choices after the plan come while the user may still be typing.
    screen.getByRole('textbox', { name: 'Composer' }).focus()
    show('working', ['go_ahead', 'change', 'leave'])
    act(() => publish())
    await choice('go_ahead')
    expect(screen.getByRole('textbox', { name: 'Composer' })).toHaveFocus()
  })

  it('names the group of choices (AC14)', async () => {
    render(<Conversation />)
    await choice('tidy')

    expect(screen.getByRole('group', { name: 'What to do next' })).toBeInTheDocument()
  })

  describe('after a plan (AC17)', () => {
    beforeEach(() => show('working', ['go_ahead', 'change', 'leave']))

    it('sends "go ahead" at once, answers no step and does not depend on the usage event (AC15)', async () => {
      const user = userEvent.setup()
      const main = ipc.request.getMockImplementation()!
      ipc.request.mockImplementation(async (route, input) => {
        if (route === 'ai.agent.guide.report_action') throw new Error('unavailable')
        return main(route, input)
      })
      render(<Conversation />)
      await user.click(await choice('go_ahead'))
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ text: 'go_ahead' })
      expect(calls('ai.agent.guide.choose')).toEqual([])
      expect(calls('ai.agent.guide.report_action')).toEqual([
        ['ai.agent.guide.report_action', { sessionId: SESSION_ID, action: 'go_ahead' }]
      ])
    })

    it('ends the guide before it sends "leave it for now"', async () => {
      const user = userEvent.setup()
      const phases: string[] = []
      sendMessage.mockImplementation(async () => void phases.push(view.phase))
      render(<Conversation />)
      await user.click(await choice('leave'))
      await waitFor(() => expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ text: 'leave' }))
      expect(phases).toEqual(['ended'])
    })

    // Catches the answer of one conversation that is sent to the one the user opened meanwhile.
    it('sends "leave it for now" to no other conversation', async () => {
      const user = userEvent.setup()
      const request = ipc.request.getMockImplementation()!
      let finish = () => {}
      const held = new Promise<void>((resolve) => (finish = resolve))
      ipc.request.mockImplementation(async (route, input) => {
        if (route === 'ai.agent.guide.choose') await held
        return request(route, input)
      })
      const { rerender } = render(<Conversation />)
      await user.click(await choice('leave'))
      rerender(<Conversation sessionId="session-2" />)
      await act(async () => finish())
      await waitFor(() => expect(view.phase).toBe('ended'))
      await act(async () => {})
      expect(sendMessage).not.toHaveBeenCalled()
    })

    it('only focuses the composer for "let me change it"', async () => {
      const user = userEvent.setup()
      const focus = vi.fn()
      const stop = EventEmitter.on(EVENT_NAMES.FOCUS_CHAT_COMPOSER, focus)
      render(<Conversation />)
      await user.click(await choice('change'))
      stop()
      expect(focus).toHaveBeenCalledExactlyOnceWith({ topicId: TOPIC_ID })
      expect(sendMessage).not.toHaveBeenCalled()
      expect(calls('ai.agent.guide.choose')).toEqual([])
    })

    it('hides the choices while a run is going and asks Main again when it ends', async () => {
      const { rerender } = render(<Conversation isRunning />)
      await waitFor(() => expect(calls('ai.agent.guide.get').length).toBeGreaterThan(0))
      expect(screen.queryByRole('group')).not.toBeInTheDocument()

      show('working', ['leave'])
      rerender(<Conversation />)
      expect(await choice('leave')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'go_ahead' })).not.toBeInTheDocument()
    })
  })

  it('attaches the folder that the user picks', async () => {
    const user = userEvent.setup()
    const attach = vi.fn()
    const stop = EventEmitter.on(EVENT_NAMES.ATTACH_AGENT_COMPOSER_PATH, attach)
    show('talking', ['choose_folder', 'something_else'])
    const main = ipc.request.getMockImplementation()!
    ipc.request.mockImplementation(async (route, input) =>
      route === 'file.select_folder' ? '/photos' : main(route, input)
    )
    render(<Conversation />)
    await user.click(await choice('choose_folder'))
    expect(calls('ai.agent.guide.report_action')).toHaveLength(1)
    await waitFor(() =>
      expect(attach).toHaveBeenCalledExactlyOnceWith({ topicId: TOPIC_ID, path: '/photos', kind: 'directory' })
    )
    stop()
  })

  describe('after a restart with a task picked and not sent', () => {
    const ownTexts = [TIDY_TEXT, RENAME_TEXT]
    beforeEach(() => {
      show('talking', ['something_else'])
      view = { ...view, task: 'tidy', drafts: { tidy: 'Tidy up.', rename: 'Rename.' } }
    })

    it('puts the text of the task back once, and never over a text of the user', async () => {
      const { unmount } = render(<Conversation sessionId="restarted" />)
      await waitFor(() => expect(prefills).toHaveBeenCalledOnce())
      expect(prefills.mock.lastCall?.[0]).toMatchObject({
        topicId: 'agent-session:restarted',
        text: TIDY_TEXT,
        ownTexts,
        onlyOwn: true,
        focus: false
      })

      // The user may have cleared the text before they come back to the conversation.
      unmount()
      render(<Conversation sessionId="restarted" />)
      await choice('something_else')
      expect(prefills).toHaveBeenCalledOnce()
    })

    it('does nothing once no text belongs in the composer', async () => {
      view = { ...view, task: undefined }
      render(<Conversation sessionId="settled" />)
      await choice('something_else')
      expect(prefills).not.toHaveBeenCalled()
    })
  })

  it('fills the composer once when a task is picked, although Main then names the task as well', async () => {
    const user = userEvent.setup()
    show('talking', TASKS)
    view = { ...view, drafts: { tidy: 'Tidy up.', rename: 'Rename.' } }
    const main = ipc.request.getMockImplementation()!
    ipc.request.mockImplementation(async (route, input) => {
      const result = await main(route, input)
      if (route === 'ai.agent.guide.choose') view = { ...view, task: 'tidy' }
      return result
    })
    render(<Conversation sessionId="picked" />)
    await user.click(await choice('tidy'))
    await choice('something_else')
    await waitFor(() => expect(prefills).toHaveBeenCalled())
    expect(prefills).toHaveBeenCalledOnce()
    expect(prefills.mock.lastCall?.[0]).not.toHaveProperty('onlyOwn')
  })

  it('follows a change that Main reports', async () => {
    show('talking', TASKS)
    render(<Conversation />)
    await choice('tidy')
    show('ended', [])
    act(() => publish())
    await waitFor(() => expect(screen.queryByRole('group')).not.toBeInTheDocument())
  })
})
