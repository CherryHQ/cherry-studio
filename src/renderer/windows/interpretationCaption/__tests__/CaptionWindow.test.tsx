import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import type { CaptionSpeaker, InterpretationCaptureStatus, InterpretationSnapshot } from '@shared/ai/interpretation'
import { interpretationErrorCodes } from '@shared/ipc/errors/interpretation'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { captionIpc, CLOCK, segment, SESSION, snapshot, stateOf, storedPreferences } from './captionFixtures'

vi.mock('@renderer/ipc', async () => (await import('./captionFixtures')).captionIpc.module)
// The menus, the sliders and what they store are what these tests are about.
vi.unmock('@cherrystudio/ui')
vi.unmock('@data/PreferenceService')
vi.unmock('@data/hooks/usePreference')
vi.stubGlobal('api', { preference: storedPreferences.api })

const { default: CaptionWindow } = await import('../CaptionWindow')
const { preferenceService } = await import('@data/PreferenceService')

const LIN: CaptionSpeaker = { id: 's1', name: 'Lin', match: 'matched' }
const GUEST: CaptionSpeaker = { id: 's2', match: 'none' }
const ADA: CaptionSpeaker = { id: 's3', name: 'Ada', match: 'unsure' }
const zh = (settled: string, tentative = '') => ({ lang: 'zh', settled, tentative })

const systemSound = (capture: InterpretationCaptureStatus) => ({
  supported: true,
  permission: 'granted',
  capture,
  ownSound: 'excluded'
})

let sequence = 0

describe('CaptionWindow', () => {
  beforeAll(() => {
    // jsdom has none of these.
    Element.prototype.setPointerCapture = vi.fn()
    Element.prototype.releasePointerCapture = vi.fn()
    Element.prototype.hasPointerCapture = () => false
    Element.prototype.scrollIntoView = vi.fn()
  })

  beforeEach(async () => {
    await i18n.changeLanguage('en-US')
    captionIpc.reset()
    captionIpc.answer('ai.interpretation.caption_window.set_layout', (layout) => ({
      stripSide: 'above',
      stripHeight: (layout as { stripHeight: number }).stripHeight,
      maxCaptionHeight: 500
    }))
    captionIpc.answer('ai.interpretation.engine.list', () => [
      {
        id: 'engine',
        languages: [
          { source: 'en', target: 'zh' },
          { source: 'ja', target: 'zh' },
          { source: 'zh', target: 'en' }
        ]
      }
    ])
    captionIpc.answer('ai.interpretation.microphone.get_state', () => ({ permission: 'granted', capture: 'on' }))
    captionIpc.answer('ai.interpretation.system_sound.get_state', () => systemSound('off'))
    vi.stubGlobal('api', { preference: storedPreferences.api })
    storedPreferences.values = {}
    preferenceService.clearCache()
    // Reports the size once, as a browser does when it starts to observe.
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly callback: (entries: []) => void) {}
        observe() {
          this.callback([])
        }
        unobserve() {}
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
      ['paused', { reason: 'user' }, 'Paused'],
      ['paused', { reason: 'screen-locked' }, 'Paused because the screen was locked'],
      ['paused', { reason: 'system-sleep' }, 'Paused because the computer went to sleep'],
      ['paused', { reason: 'microphone-unavailable' }, 'Paused because the microphone is unavailable'],
      ['paused', { reason: 'system-sound-unavailable' }, "Paused because the computer's sound is unavailable"],
      ['paused', { reason: 'sound-unavailable' }, 'Paused because neither the microphone nor the computer can be heard']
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

    it('tells for a while how much is missing after lost sound', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      await open(snapshot('running', { segments: [segment('a', 1, 'Hi', { final: true })] }))
      await send({ type: 'gap', gap: { fromMs: 1_000, toMs: 4_200, reason: 'audio-lost' } })
      expect(status()).toBe('The sound cut out. 3 s have no captions.')
      await act(() => vi.advanceTimersByTimeAsync(6_100))
      expect(status()).toBe('')
    })

    it('says for as long as it lasts which of two sources is missing, then how much of it', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      captionIpc.answer('ai.interpretation.system_sound.get_state', () => systemSound('lost'))
      await open(snapshot('running', { segments: [segment('a', 1, 'Hi', { final: true })] }))
      const missing = 'The computer cannot be heard, only the microphone.'
      expect(status()).toBe(missing)
      await send({ type: 'segment', segment: segment('b', 1, 'Still here', { final: true }) })
      await act(() => vi.advanceTimersByTimeAsync(60_000))
      expect(status()).toBe(missing)

      await act(async () => captionIpc.emit('ai.interpretation.system_sound.state_changed', systemSound('on')))
      await send({ type: 'gap', gap: { fromMs: 1_000, toMs: 61_000, reason: 'audio-lost', missing: 'system' } })
      expect(status()).toBe("The computer's sound cut out. 60 s have captions of the microphone only.")
      await act(() => vi.advanceTimersByTimeAsync(6_100))
      expect(status()).toBe('')
    })

    it('does not blame the microphone for what a reading cut off', async () => {
      await open(snapshot('running', { segments: [segment('a', 1, 'Hi', { final: true })] }))
      const gap = { fromMs: 1_000, toMs: 4_000, reason: 'reading-aloud', missing: 'microphone' }
      await send({ type: 'gap', gap })
      expect(status()).toBe(
        'The microphone was silent while a translation was read. 3 s of someone in the room are missing.'
      )
    })

    it('offers the page for system sound when that permission is missing', async () => {
      await open(snapshot('failed', { state: { reason: 'system_sound_permission' } }))
      expect(screen.getByRole('alert')).toHaveTextContent("Permission to record the computer's sound is required.")
      await userEvent.click(screen.getByRole('button', { name: 'Open system settings' }))
      expect(captionIpc.requestsTo('ai.interpretation.system_sound.open_settings')).toHaveLength(1)
      expect(captionIpc.requestsTo('ai.interpretation.microphone.open_settings')).toHaveLength(0)
    })

    it('offers system settings when microphone permission is denied', async () => {
      await open(snapshot('failed', { state: { reason: 'microphone_permission' } }))
      expect(screen.getByRole('alert')).toHaveTextContent('Microphone permission is required for live interpretation.')
      await userEvent.click(screen.getByRole('button', { name: 'Open system settings' }))
      expect(captionIpc.requestsTo('ai.interpretation.microphone.open_settings')).toHaveLength(1)
      expect(screen.getByRole('button', { name: 'Start again' })).toBeVisible()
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

  describe('toolbar', () => {
    const toolbar = () => screen.queryByRole('toolbar', { name: 'Interpretation controls' })
    const button = (name: string | RegExp) => within(toolbar()!).getByRole('button', { name })
    const captions = () => screen.getByRole('group', { name: 'Live captions' })
    const strips = () =>
      captionIpc
        .requestsTo('ai.interpretation.caption_window.set_layout')
        .map((layout) => (layout as { stripHeight: number }).stripHeight)
    const introductionOver = () => act(() => vi.advanceTimersByTimeAsync(5_100))
    /** Timers move only when a test says so. */
    const openWithTimers = async (opened: InterpretationSnapshot) => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const view = await open(opened)
      return { ...view, user: userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) }) }
    }

    it('shows itself for a moment, then only for the pointer and the keyboard', async () => {
      const { user } = await openWithTimers(snapshot('running'))
      expect(toolbar()).toBeVisible()
      await introductionOver()
      expect(toolbar()).not.toBeInTheDocument()

      await user.hover(captions())
      expect(toolbar()).toBeVisible()
      await user.unhover(captions())
      await user.pointer({ target: document.body })
      expect(toolbar()).not.toBeInTheDocument()

      await user.tab()
      expect(captions()).toHaveFocus()
      expect(toolbar()).toBeVisible()
      await user.tab()
      expect(button('Pause')).toHaveFocus()
      act(() => button('Pause').blur())
      expect(toolbar()).not.toBeInTheDocument()
    })

    it('leaves the state in words when it hides', async () => {
      await openWithTimers(snapshot('reconnecting'))
      await introductionOver()
      expect(toolbar()).not.toBeInTheDocument()
      expect(screen.getByText('Connection lost. Reconnecting…', { selector: 'span' })).toBeVisible()
    })

    it('stays while the session is paused and keeps the focus when it continues', async () => {
      const { user } = await openWithTimers(snapshot('paused', { state: { reason: 'user' } }))
      await introductionOver()
      expect(toolbar()).toHaveTextContent('Paused')
      await user.tab()
      await user.tab()
      expect(button('Continue')).toHaveFocus()
      await user.keyboard('{Enter}')
      expect(captionIpc.requestsTo('ai.interpretation.session.resume')).toEqual([{ sessionId: SESSION }])
      await send({ type: 'state', state: stateOf('running'), clock: CLOCK })
      expect(button('Pause')).toHaveFocus()
    })

    it.each([
      ['starting', ['Pause', 'Languages']],
      ['running', []],
      ['switching', ['Pause']],
      ['reconnecting', []],
      ['paused', []],
      ['stopping', ['Pause', 'Stop', 'Languages']]
    ] as const)('offers only what is possible while %s', async (phase, disabled) => {
      await open(snapshot(phase, { state: phase === 'paused' ? { reason: 'user' } : {} }))
      const names = [phase === 'paused' ? 'Continue' : 'Pause', 'Stop', 'Languages', 'Text to show', 'Text style']
      const buttons = within(toolbar()!).getAllByRole('button')
      expect(buttons.map((element) => element.getAttribute('aria-label')?.split(':')[0])).toEqual(names)
      expect(names.filter((_, index) => (buttons[index] as HTMLButtonElement).disabled)).toEqual(disabled)
    })

    it.each(['starting', 'running', 'paused', 'reconnecting', 'stopping'] as const)(
      'says where the audio goes while %s',
      async (phase) => {
        const { unmount } = await open(snapshot(phase, { state: { reason: 'user' } }))
        expect(toolbar()).toHaveTextContent('Audio stays on this computer')
        unmount()

        const engine = { id: 'engine', name: 'Engine', kind: 'cloud', service: 'Example Cloud' }
        await open(snapshot(phase, { state: { reason: 'user', engine } }))
        expect(toolbar()).toHaveTextContent('Audio is sent to Example Cloud')
      }
    )

    it('counts the time while the session runs and stops with it', async () => {
      await openWithTimers(snapshot('running', { clock: { elapsedMs: 58_000, running: true } }))
      expect(toolbar()).toHaveTextContent('00:58')
      await act(() => vi.advanceTimersByTimeAsync(3_000))
      expect(toolbar()).toHaveTextContent('01:01')

      const clock = { elapsedMs: 61_500, running: false }
      await send({ type: 'state', state: stateOf('paused', { reason: 'user' }), clock })
      await act(() => vi.advanceTimersByTimeAsync(1_500))
      expect(toolbar()).toHaveTextContent('01:01')
    })

    it('adds no time when it appears long after the clock has stopped', async () => {
      const { user } = await openWithTimers(snapshot('stopping', { clock: { elapsedMs: 58_000, running: false } }))
      await introductionOver()
      await user.hover(captions())
      expect(toolbar()).toHaveTextContent('00:58')
    })

    it('pauses and stops the session', async () => {
      await open(snapshot('running'))
      await userEvent.click(button('Pause'))
      await userEvent.click(button('Stop'))
      expect(captionIpc.requestsTo('ai.interpretation.session.pause')).toEqual([{ sessionId: SESSION }])
      expect(captionIpc.requestsTo('ai.interpretation.session.stop')).toEqual([{ sessionId: SESSION }])
    })

    it('moves between its buttons with the arrow keys and leaves the window where it is', async () => {
      await open(snapshot('running'))
      act(() => button('Pause').focus())
      await userEvent.keyboard('{ArrowRight}')
      expect(button('Stop')).toHaveFocus()
      await userEvent.keyboard('{ArrowLeft}{ArrowLeft}')
      expect(button('Text style')).toHaveFocus()
      expect(captionIpc.requestsTo('ai.interpretation.caption_window.move_by')).toEqual([])
    })

    it('makes room before a menu opens, and gives it back after it has closed', async () => {
      let place = (_: unknown) => {}
      await open(snapshot('running'))
      const [strip] = strips()
      captionIpc.answer(
        'ai.interpretation.caption_window.set_layout',
        () => new Promise((resolve) => (place = resolve))
      )
      await userEvent.click(button('Text to show'))
      expect(strips().at(-1)).toBeGreaterThan(strip)
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()

      await act(async () => place({ stripSide: 'above', stripHeight: strips().at(-1), maxCaptionHeight: 500 }))
      expect(screen.getByRole('menu')).toBeVisible()
      await userEvent.keyboard('{Escape}')
      await waitFor(() => expect(strips().at(-1)).toBe(strip))
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    })

    it('closes a menu when another window takes over', async () => {
      await open(snapshot('running'))
      await userEvent.click(button('Text style'))
      expect(await screen.findByRole('dialog', { name: 'Text style' })).toBeVisible()
      fireEvent.blur(window)
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    })

    it('offers the languages of this engine, two-way ones first, and changes them in the session', async () => {
      const directions = [
        { source: 'zh', target: 'en' },
        { source: 'en', target: 'zh' }
      ]
      await open(snapshot('running', { state: { directions } }))
      await userEvent.click(button('Languages: Chinese ⇄ English'))
      const options = await screen.findAllByRole('menuitemradio')
      expect(options.map((option) => option.textContent)).toEqual([
        'English ⇄ Chinese',
        'English → Chinese',
        'Japanese → Chinese',
        'Chinese → English'
      ])
      // The same two directions, whichever comes first.
      expect(options.map((option) => option.ariaChecked)).toEqual(['true', 'false', 'false', 'false'])

      await userEvent.click(options[2])
      expect(captionIpc.requestsTo('ai.interpretation.session.set_directions')).toEqual([
        { sessionId: SESSION, directions: [{ source: 'ja', target: 'zh' }] }
      ])
    })

    it('keeps the focus on the language button during the change, without another choice', async () => {
      const { user } = await openWithTimers(snapshot('running'))
      await user.tab()
      await user.tab()
      await user.keyboard('{ArrowRight}{ArrowRight}{Enter}')
      await user.click(await screen.findByRole('menuitemradio', { name: 'Japanese → Chinese' }))
      await send({ type: 'state', state: stateOf('switching'), clock: CLOCK })
      expect(button(/^Languages/)).toHaveFocus()

      await user.keyboard('{Enter}')
      for (const option of await screen.findAllByRole('menuitemradio')) expect(option).toHaveAttribute('data-disabled')
    })

    it('says why the languages did not change', async () => {
      const { user } = await openWithTimers(snapshot('running', { segments: [segment('a', 1, 'Hi', { final: true })] }))
      captionIpc.answer('ai.interpretation.session.set_directions', () => {
        throw new IpcError(interpretationErrorCodes.language_unsupported, 'no')
      })
      await user.click(button(/^Languages/))
      await user.click(await screen.findByRole('menuitemradio', { name: 'Japanese → Chinese' }))
      expect(status()).toBe(i18n.t('interpretation.error.language_unsupported'))
      expect(groups()).toEqual(['Hi'])
      await act(() => vi.advanceTimersByTimeAsync(6_100))
      expect(status()).toBe('')
    })

    it.each([
      ['Translation only', '你好', 'translation'],
      ['Original only', 'Hello', 'original'],
      ['Original and translation', 'Hello你好', 'bilingual']
    ] as const)('shows "%s" and keeps the choice', async (name, text, stored) => {
      storedPreferences.values = {
        'feature.interpretation.caption.content': stored === 'bilingual' ? 'original' : 'bilingual'
      }
      await open(
        snapshot('running', { segments: [segment('a', 1, 'Hello', { translation: zh('你好'), final: true })] })
      )
      await userEvent.click(button('Text to show'))
      await userEvent.click(await screen.findByRole('menuitemradio', { name }))
      expect(groups()).toEqual([text])
      expect(storedPreferences.values['feature.interpretation.caption.content']).toBe(stored)
    })

    it('keeps the order of what was said when the text to show changes', async () => {
      storedPreferences.values = { 'feature.interpretation.caption.content': 'translation' }
      const segments = [
        segment('a', 1, 'Interrupted', { final: true }),
        segment('b', 1, 'Hello', { translation: zh('你好'), final: true })
      ]
      await open(snapshot('running', { segments }))
      expect(groups()).toEqual(['你好'])
      await userEvent.click(button('Text to show'))
      await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Original only' }))
      expect(groups()).toEqual(['Interrupted', 'Hello'])
    })

    it('says that it listens until there is something to show in the chosen language', async () => {
      storedPreferences.values = { 'feature.interpretation.caption.content': 'translation' }
      await open(snapshot('running', { segments: [segment('a', 1, 'Hello')] }))
      expect(status()).toBe('Listening. Captions appear when someone speaks.')
      await send({ type: 'segment', segment: segment('a', 2, 'Hello', { translation: zh('你好') }) })
      expect(status()).toBe('')
    })

    it('applies a preset with its opacities and keeps size and lines', async () => {
      storedPreferences.values = {
        'feature.interpretation.caption.font_size': 40,
        'feature.interpretation.caption.text_opacity': 60
      }
      await open(snapshot('running'))
      await userEvent.click(button('Text style'))
      await userEvent.click(await screen.findByRole('radio', { name: 'None' }))
      expect(storedPreferences.values).toEqual({
        'feature.interpretation.caption.preset': 'clear',
        'feature.interpretation.caption.background_opacity': 0,
        'feature.interpretation.caption.text_opacity': 100,
        'feature.interpretation.caption.font_size': 40
      })
      expect(screen.getByRole('radio', { name: 'None' })).toBeChecked()
    })

    it('changes the text with the sliders, within the limits', async () => {
      storedPreferences.values = { 'feature.interpretation.caption.font_size': 71 }
      await open(snapshot('running', { segments: [segment('a', 1, 'Hi', { translation: zh('嗨') })] }))
      const shown = () => within(screen.getByRole('listitem')).getByText('嗨').style.fontSize
      expect(shown()).toBe('71px')
      await userEvent.click(button('Text style'))
      const size = await screen.findByRole('slider', { name: 'Text size' })
      act(() => size.focus())
      await userEvent.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}')
      expect(shown()).toBe('72px')
      expect(storedPreferences.values['feature.interpretation.caption.font_size']).toBe(72)
    })

    it('hands the focus to the captions when the session ends', async () => {
      vi.spyOn(document, 'hasFocus').mockReturnValue(true)
      await open(snapshot('stopping'))
      act(() => button('Text style').focus())
      await send({ type: 'state', state: stateOf('stopped'), clock: { elapsedMs: 1_000, running: false } })
      expect(captions()).toHaveFocus()
    })
  })
})
