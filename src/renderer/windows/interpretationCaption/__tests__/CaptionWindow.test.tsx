import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import type { CaptionSpeaker, InterpretationSnapshot } from '@shared/ai/interpretation'
import { interpretationErrorCodes } from '@shared/ipc/errors/interpretation'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { captionIpc, CLOCK, segment, SESSION, snapshot, stateOf } from './captionFixtures'

vi.mock('@renderer/ipc', async () => (await import('./captionFixtures')).captionIpc.module)

const { default: CaptionWindow } = await import('../CaptionWindow')

const LIN: CaptionSpeaker = { id: 's1', name: 'Lin', match: 'matched' }
const GUEST: CaptionSpeaker = { id: 's2', match: 'none' }
const ADA: CaptionSpeaker = { id: 's3', name: 'Ada', match: 'unsure' }
const zh = (settled: string, tentative = '') => ({ lang: 'zh', settled, tentative })

let sequence = 0

describe('CaptionWindow', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US')
    captionIpc.reset()
    captionIpc.answer('ai.interpretation.caption_window.set_layout', () => ({
      stripSide: 'above',
      maxCaptionHeight: 500
    }))
    // Reports the size once, as a browser does when it starts to observe.
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly callback: () => void) {}
        observe() {
          this.callback()
        }
        disconnect() {}
      }
    )
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  async function open(opened: InterpretationSnapshot) {
    sequence = opened.sequence
    captionIpc.answer('ai.interpretation.session.get_snapshot', () => opened)
    const view = render(<CaptionWindow />)
    await waitFor(() => expect(captionIpc.requestsTo('ai.interpretation.caption_window.set_layout')).not.toEqual([]))
    // Lets the answer to that request arrive.
    await act(async () => {})
    return view
  }
  const send = (event: object) =>
    act(async () =>
      captionIpc.emit('ai.interpretation.session_event', { sequence: ++sequence, sessionId: SESSION, ...event })
    )
  const groups = () => screen.getAllByRole('listitem').map((item) => item.textContent)
  const status = () => screen.getByRole('status').textContent

  it('keeps speaker, original and translation of one person together', async () => {
    await open(
      snapshot('running', {
        segments: [
          segment('a', 1, 'Welcome.', { speaker: LIN, translation: zh('欢迎。'), final: true }),
          segment('b', 1, 'Thanks.', { speaker: GUEST, translation: zh('谢谢。') })
        ]
      })
    )
    expect(groups()).toEqual(['LinWelcome.欢迎。', 'Speaker 2Thanks.谢谢。'])
  })

  it('says when it only believes to know who speaks, and corrects the name everywhere', async () => {
    await open(snapshot('running', { segments: [segment('a', 1, 'Hi.', { speaker: ADA, final: true })] }))
    expect(groups()).toEqual(['Ada?Hi.'])

    await send({ type: 'segment', segment: segment('b', 1, 'Yes.', { speaker: { ...ADA, match: 'manual' } }) })
    expect(groups()).toEqual(['AdaHi.', 'AdaYes.'])
  })

  it('marks words that may still change', async () => {
    await open(
      snapshot('running', {
        segments: [segment('a', 1, '', { source: { lang: 'en', settled: 'Keep the ', tentative: 'sheep' } })]
      })
    )
    const uncertain = within(screen.getByRole('listitem')).getByText('sheep')
    expect(uncertain).not.toHaveTextContent('Keep')
    // The class is the contract: settled and tentative words have to look different.
    expect(uncertain).toHaveClass('opacity-70')

    await send({ type: 'segment', segment: segment('a', 2, 'Keep the ship') })
    expect(groups()).toEqual(['Keep the ship'])
    expect(within(screen.getByRole('listitem')).getByText('Keep the ship')).not.toHaveClass('opacity-70')
  })

  it('shows a new speaker as soon as the previous translation is complete', async () => {
    await open(snapshot('running', { segments: [segment('a', 1, 'Question?', { speaker: LIN })] }))
    await send({ type: 'segment', segment: segment('b', 1, 'Answer', { speaker: GUEST }) })
    expect(groups()).toEqual(['LinQuestion?'])

    await send({
      type: 'segment',
      segment: segment('a', 2, 'Question?', { speaker: LIN, translation: zh('问题？'), final: true })
    })
    expect(groups()).toEqual(['LinQuestion?问题？', 'Speaker 2Answer'])
  })

  it('shows a waiting speaker after three seconds without any new event', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await open(snapshot('running', { segments: [segment('a', 1, 'Question?')] }))
    await send({ type: 'segment', segment: segment('b', 1, 'Answer') })
    await act(() => vi.advanceTimersByTimeAsync(2_800))
    expect(groups()).toEqual(['Question?'])
    await act(() => vi.advanceTimersByTimeAsync(300))
    expect(groups()).toEqual(['Question?', 'Answer'])
  })

  it('reads out a translation when it is complete, not while it grows', async () => {
    const { container } = await open(snapshot('running'))
    const announced = () => container.querySelector('[aria-live="polite"]:not([role])')?.textContent
    await send({ type: 'segment', segment: segment('a', 1, 'Hello', { translation: zh('你') }) })
    expect(announced()).toBe('')
    await send({ type: 'segment', segment: segment('a', 2, 'Hello', { translation: zh('你好'), final: true }) })
    expect(announced()).toBe('你好')
  })

  describe('states', () => {
    it.each([
      ['starting', {}, 'Getting ready…'],
      ['running', {}, 'Listening. Captions appear when someone speaks.'],
      ['switching', {}, 'Changing the language…'],
      ['reconnecting', {}, 'Connection lost. Reconnecting…'],
      ['stopping', {}, 'Finishing the last sentence…'],
      ['paused', { reason: 'user' }, 'PausedContinue'],
      ['paused', { reason: 'screen-locked' }, 'Paused because the screen was lockedContinue'],
      ['paused', { reason: 'system-sleep' }, 'Paused because the computer went to sleepContinue']
    ] as const)('says what happens while %s %o', async (phase, state, text) => {
      await open(snapshot(phase, { state }))
      expect(status()).toBe(text)
    })

    it.each([
      ['silence', 'Nobody is speaking.'],
      ['noise', 'There is sound, but nobody is speaking.'],
      ['no-signal', 'No sound is coming in. Check whether the microphone is muted.']
    ] as const)('explains a long quiet stretch with %s and stops once someone speaks', async (listening, text) => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      await open(snapshot('running', { segments: [segment('a', 1, 'Hi', { final: true })] }))
      await send({ type: 'listening', listening: 'silence' })
      await act(() => vi.advanceTimersByTimeAsync(6_000))
      await send({ type: 'listening', listening })
      expect(status()).toBe('')

      await act(() => vi.advanceTimersByTimeAsync(4_100))
      expect(status()).toBe(text)
      await send({ type: 'listening', listening: 'speech' })
      expect(status()).toBe('')
    })

    it('tells for a while how much is missing after a connection gap', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      await open(snapshot('running', { segments: [segment('a', 1, 'Hi', { final: true })] }))
      await send({ type: 'gap', gap: { fromMs: 1_000, toMs: 6_100, reason: 'connection-lost' } })
      expect(status()).toBe('The connection was lost. 5 s have no captions.')
      await act(() => vi.advanceTimersByTimeAsync(6_100))
      expect(status()).toBe('')
    })

    it.each([
      [100, ''],
      [999, ''],
      [1_000, 'The connection was lost. 1 s have no captions.'],
      [1_499, 'The connection was lost. 1 s have no captions.'],
      [1_500, 'The connection was lost. 2 s have no captions.']
    ])('neither mentions a gap below one second nor exaggerates a longer one (%i ms)', async (duration, text) => {
      await open(snapshot('running', { segments: [segment('a', 1, 'Hi', { final: true })] }))
      await send({ type: 'gap', gap: { fromMs: 5_000, toMs: 5_000 + duration, reason: 'connection-lost' } })
      expect(status()).toBe(text)
    })

    it.each([
      ['for the rest of its time', 3_000, 'The connection was lost. 5 s have no captions.'],
      ['not again once that is over', 7_000, '']
    ])('tells a window that opens late about the last gap %s', async (_name, sinceMs, text) => {
      const gaps = [
        { fromMs: 1_000, toMs: 6_000, reason: 'connection-lost' as const },
        { fromMs: 6_500, toMs: 6_600, reason: 'connection-lost' as const }
      ]
      const segments = [segment('a', 1, 'Hi', { final: true })]
      await open(snapshot('running', { segments, gaps, clock: { elapsedMs: 6_000 + sinceMs, running: true } }))
      expect(status()).toBe(text)
    })

    it.each([
      [3_000, 'The connection was lost. 5 s have no captions.'],
      [6_500, '']
    ])('tells about a gap for the same time before and after a reload, without pauses (%i ms)', async (ms, text) => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const gap = { fromMs: 1_000, toMs: 6_000, reason: 'connection-lost' as const }
      const clock = (elapsedMs: number, running = true) => ({ elapsedMs, running })
      const segments = [segment('a', 1, 'Hi', { final: true })]
      const { unmount } = await open(snapshot('running', { segments, clock: clock(6_000) }))
      await send({ type: 'gap', gap })
      await act(() => vi.advanceTimersByTimeAsync(2_000))
      await send({ type: 'state', state: stateOf('paused', { reason: 'user' }), clock: clock(8_000, false) })
      await act(() => vi.advanceTimersByTimeAsync(10_000))
      await send({ type: 'state', state: stateOf('running'), clock: clock(8_000) })
      await act(() => vi.advanceTimersByTimeAsync(ms - 2_000))
      expect(status()).toBe(text)

      unmount()
      await open(snapshot('running', { segments, gaps: [gap], clock: clock(6_000 + ms) }))
      expect(status()).toBe(text)
    })

    it('keeps telling about a gap when a negligible one follows', async () => {
      await open(snapshot('running', { segments: [segment('a', 1, 'Hi', { final: true })] }))
      await send({ type: 'gap', gap: { fromMs: 1_000, toMs: 6_100, reason: 'connection-lost' } })
      await send({ type: 'gap', gap: { fromMs: 7_000, toMs: 7_100, reason: 'connection-lost' } })
      expect(status()).toBe('The connection was lost. 5 s have no captions.')
    })

    it('continues a paused session', async () => {
      await open(snapshot('paused', { state: { reason: 'screen-locked' } }))
      await userEvent.click(screen.getByRole('button', { name: 'Continue' }))
      expect(captionIpc.requestsTo('ai.interpretation.session.resume')).toEqual([{ sessionId: SESSION }])
    })

    it('replaces the captions with the reason of a failure and can start the same session again', async () => {
      await open(snapshot('running', { segments: [segment('a', 1, 'Hi')] }))
      await send({ type: 'state', state: stateOf('failed', { reason: 'connection_lost' }), clock: CLOCK })
      expect(screen.getByRole('alert')).toHaveTextContent('The connection could not be restored.')
      expect(screen.queryByRole('listitem')).not.toBeInTheDocument()

      captionIpc.answer('ai.interpretation.session.start', () => {
        throw new IpcError(interpretationErrorCodes.busy, 'busy')
      })
      await userEvent.click(screen.getByRole('button', { name: 'Start again' }))
      expect(captionIpc.requestsTo('ai.interpretation.session.start')).toEqual([
        { engineId: 'engine', directions: [{ source: 'en', target: 'zh' }] }
      ])
      expect(screen.getByRole('alert')).toHaveTextContent('Another recording or interpretation is still running.')
    })

    it('sums up a stopped session and closes the window', async () => {
      await open(
        snapshot('stopped', {
          clock: { elapsedMs: 3_723_000, running: false },
          segments: [segment('a', 1, 'Hi', { final: true }), segment('b', 1, 'Bye', { final: true })]
        })
      )
      expect(screen.getByText('1:02:03 · Sentences: 2')).toBeVisible()
      await userEvent.click(screen.getByRole('button', { name: 'Close' }))
      expect(captionIpc.requestsTo('window.close')).toHaveLength(1)
    })
  })

  describe('moving the window', () => {
    const captions = () => screen.getByRole('group', { name: 'Live captions' })
    const steps = () => captionIpc.requestsTo('ai.interpretation.caption_window.drag')
    // jsdom has no PointerEvent, so testing-library would drop the coordinates.
    const point = (element: Element, type: string, screenX: number) =>
      fireEvent(element, new MouseEvent(type, { bubbles: true, screenX }))

    beforeEach(() => {
      Element.prototype.setPointerCapture = vi.fn()
    })

    it('moves with the arrow keys, and further with Shift', async () => {
      await open(snapshot('running'))
      act(() => captions().focus())
      await userEvent.keyboard('{ArrowLeft}{Shift>}{ArrowDown}{/Shift}a')
      expect(captionIpc.requestsTo('ai.interpretation.caption_window.move_by')).toEqual([
        { x: -10, y: 0 },
        { x: 0, y: 40 }
      ])
    })

    it('holds the captions where they were pressed, and lets go without a move when the pointer hardly moved', async () => {
      await open(snapshot('running'))
      point(captions(), 'pointerdown', 0)
      expect(steps()).toEqual(['start'])
      point(captions(), 'pointermove', 2)
      point(captions(), 'pointerup', 2)
      expect(steps()).toEqual(['start', 'cancel'])
    })

    it('moves the captions with the pointer until it is released', async () => {
      await open(snapshot('running'))
      point(captions(), 'pointerdown', 0)
      point(captions(), 'pointermove', 20)
      await waitFor(() => expect(steps()).toEqual(['start', 'move']))
      point(captions(), 'pointerup', 20)
      point(captions(), 'pointermove', 40)
      expect(steps()).toEqual(['start', 'move', 'end'])
    })

    it('does not drag from a button', async () => {
      await open(snapshot('stopped'))
      const button = within(captions()).getByRole('button', { name: 'Start again' })
      point(button, 'pointerdown', 0)
      point(button, 'pointermove', 50)
      expect(steps()).toEqual([])
    })
  })
})
