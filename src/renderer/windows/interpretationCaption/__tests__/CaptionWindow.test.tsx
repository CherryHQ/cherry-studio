import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  captionIpc,
  CLOCK,
  segment,
  SESSION,
  snapshot,
  stateOf,
  storedPreferences
} from '@renderer/components/interpretation/__tests__/captionFixtures'
import i18n from '@renderer/i18n/resolver'
import type {
  CaptionSpeaker,
  InterpretationCaptureStatus,
  InterpretationSnapshot,
  SpokenTranslationState
} from '@shared/ai/interpretation'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import { interpretationErrorCodes } from '@shared/ipc/errors/interpretation'
import { IpcError } from '@shared/ipc/errors/IpcError'

const platform = vi.hoisted(() => ({ isLinux: false }))

vi.mock(
  '@renderer/ipc',
  async () => (await import('@renderer/components/interpretation/__tests__/captionFixtures')).captionIpc.module
)
vi.mock('@renderer/utils/platform', async (original) => ({
  ...(await original<object>()),
  get isLinux() {
    return platform.isLinux
  }
}))
// The menus, the sliders and what they store are what these tests are about.
vi.unmock('@cherrystudio/ui')
vi.unmock('@data/PreferenceService')
vi.unmock('@data/hooks/usePreference')
vi.stubGlobal('api', { preference: storedPreferences.api })

const { default: CaptionWindow } = await import('../CaptionWindow')
const { preferenceService } = await import('@data/PreferenceService')

const LIN: CaptionSpeaker = { id: 's1', number: 1, name: 'Lin', match: 'matched' }
const GUEST: CaptionSpeaker = { id: 's2', number: 2, match: 'none' }
const ADA: CaptionSpeaker = { id: 's3', number: 3, name: 'Ada', match: 'unsure' }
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
    MockUseCacheUtils.resetMocks()
    captionIpc.answer('ai.interpretation.caption_window.set_layout', (layout) => ({
      stripSide: 'above',
      stripHeight: (layout as { stripHeight: number }).stripHeight,
      maxCaptionHeight: 500,
      widthPercent: 64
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
    platform.isLinux = false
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
    const view = render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <CaptionWindow />
      </SWRConfig>
    )
    await waitFor(() => expect(captionIpc.requestsTo('ai.interpretation.caption_window.set_layout')).not.toEqual([]))
    // Lets the answer to that request arrive.
    await act(async () => {})
    return view
  }
  const send = (event: object) =>
    act(async () =>
      captionIpc.emit('ai.interpretation.session_event', { sequence: ++sequence, sessionId: SESSION, ...event })
    )
  const sendSpoken = (state: SpokenTranslationState) =>
    act(async () => captionIpc.emit('ai.interpretation.spoken.state_changed', state))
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

  it('shows who spoke in a finished caption once that is known, without moving other numbers', async () => {
    await open(
      snapshot('running', {
        segments: [
          segment('a', 1, 'Question?', { translation: zh('问题？'), final: true }),
          segment('b', 1, 'Answer.', { translation: zh('回答。'), final: true })
        ]
      })
    )
    await send({ type: 'speaker', speaker: { id: 'v1', number: 1, match: 'none' }, segmentIds: ['b'] })
    expect(groups()).toEqual(['Question?问题？', 'Speaker 1Answer.回答。'])
    await send({ type: 'speaker', speaker: { id: 'v2', number: 2, match: 'none' }, segmentIds: ['a'] })
    expect(groups()).toEqual(['Speaker 2Question?问题？', 'Speaker 1Answer.回答。'])

    await send({ type: 'speaker', speaker: { id: 'v1', number: 1, name: 'Anna', match: 'manual' }, segmentIds: ['b'] })
    expect(groups()).toEqual(['Speaker 2Question?问题？', 'AnnaAnswer.回答。'])

    await send({ type: 'speaker', segmentIds: ['a'] })
    expect(groups()).toEqual(['Question?问题？', 'AnnaAnswer.回答。'])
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

    it.each([
      ['connection-lost', 'The connection was lost. 5 s have no captions.'],
      ['not-recognized', 'Some speech was not recognized. 5 s have no captions.'],
      ['not-translated', '5 s of speech were not translated.']
    ] as const)('tells for a while how much is missing and why: %s', async (reason, text) => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      await open(snapshot('running', { segments: [segment('a', 1, 'Hi', { final: true })] }))
      await send({ type: 'gap', gap: { fromMs: 1_000, toMs: 6_100, reason } })
      expect(status()).toBe(text)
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

    it.each([
      ['microphone', 'The microphone cut out. 5 s have captions of the computer only.'],
      ['system', "The computer's sound cut out. 5 s have captions of the microphone only."]
    ] as const)('says which of two sources was missing: %s', async (missing, text) => {
      await open(snapshot('running', { segments: [segment('a', 1, 'Hi', { final: true })] }))
      await send({ type: 'gap', gap: { fromMs: 1_000, toMs: 6_100, reason: 'audio-lost', missing } })
      expect(status()).toBe(text)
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

    describe('while a translation is read aloud', () => {
      const SIGN = 'Reading the translation. The microphone is silent until it ends.'
      const sign = () => screen.queryByText(SIGN)
      const reading = { sessionId: SESSION, segmentId: 'a', fromMs: 2_000, microphoneSilent: true }
      const segments = [segment('a', 1, 'Hi', { final: true })]
      const clock = { elapsedMs: 2_000, running: true }

      it('says that the microphone is silent until the echo is over, and leaves the announcement to the voice', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        await open(snapshot('running', { segments, clock }))
        expect(sign()).not.toBeInTheDocument()
        await sendSpoken({ reading })
        await act(() => vi.advanceTimersByTimeAsync(3_000))
        expect(sign()).toBeVisible()
        expect(status()).toBe('')

        await sendSpoken({ reading: { ...reading, toMs: 5_500 } })
        expect(sign()).toBeVisible()
        await act(() => vi.advanceTimersByTimeAsync(700))
        expect(sign()).not.toBeInTheDocument()
      })

      it.each([
        ['the microphone keeps listening', { ...reading, microphoneSilent: false }],
        ['another session was read', { ...reading, sessionId: 'another' }]
      ])('says nothing when %s', async (_name, other) => {
        await open(snapshot('running', { segments, clock }))
        await sendSpoken({ reading: other })
        expect(sign()).not.toBeInTheDocument()
        expect(screen.queryByText(/microphone/i)).not.toBeInTheDocument()
      })

      it('does not call the silence a fault, but still tells what is missing', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        await open(snapshot('running', { segments, clock }))
        await send({ type: 'listening', listening: 'no-signal' })
        await act(() => vi.advanceTimersByTimeAsync(11_000))
        expect(status()).toContain('No sound is coming in.')
        await sendSpoken({ reading: { ...reading, fromMs: 13_000 } })
        expect(sign()).toBeVisible()
        expect(status()).toBe('')

        await send({ type: 'gap', gap: { fromMs: 2_000, toMs: 5_000, reason: 'reading-aloud' } })
        expect(status()).toBe(
          'The microphone was silent while a translation was read. 3 s of someone in the room are missing.'
        )
      })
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

    it.each([
      ['model_installing', 'The local model is still being installed.'],
      ['insufficient_memory', 'There is not enough free memory for the local models.']
    ] as const)('says why the local models cannot start: %s', async (reason, text) => {
      await open(snapshot('starting'))
      await send({ type: 'state', state: stateOf('failed', { reason }), clock: CLOCK })
      expect(screen.getByRole('alert')).toHaveTextContent(text)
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

  describe('changing the width', () => {
    const captions = () => screen.getByRole('group', { name: 'Live captions' })
    const handle = () => within(captions()).getByRole('slider', { name: 'Width' })
    const pulls = () => captionIpc.requestsTo('ai.interpretation.caption_window.drag_side')
    const point = (element: Element, type: string, screenX: number) =>
      fireEvent(element, new MouseEvent(type, { bubbles: true, screenX }))

    it.each(['left', 'right'] as const)('pulls the %s side without moving the captions', async (side) => {
      await open(snapshot('running'))
      const sides = captions().querySelectorAll('[data-pulls]')
      const target = side === 'right' ? handle() : sides[0]
      point(target, 'pointerdown', 0)
      point(target, 'pointermove', 20)
      await waitFor(() => expect(pulls()).toHaveLength(2))
      point(target, 'pointerup', 20)
      expect(pulls()).toEqual(['start', 'move', 'end'].map((step) => ({ side, step })))
      expect(captionIpc.requestsTo('ai.interpretation.caption_window.drag')).toEqual([])
    })

    it('has a slider for the keyboard, which says how wide the captions are', async () => {
      await open(snapshot('running'))
      expect(handle()).toHaveAttribute('aria-valuetext', '64%')
      act(() => handle().focus())
      await userEvent.keyboard('{ArrowRight}{Shift>}{ArrowLeft}{/Shift}{Shift>}{Home}{/Shift}{End}a')
      expect(captionIpc.requestsTo('ai.interpretation.caption_window.widen_by')).toEqual([1, -5, -100, 100])
      expect(captionIpc.requestsTo('ai.interpretation.caption_window.move_by')).toEqual([])
    })

    it('shows the handles with the toolbar only, and none on the closing card', async () => {
      const handles = () => screen.queryByRole('slider', { name: 'Width' })
      vi.useFakeTimers({ shouldAdvanceTime: true })
      await open(snapshot('running'))
      expect(handles()).toBeInTheDocument()
      await act(() => vi.advanceTimersByTimeAsync(5_000))
      expect(handles()).not.toBeInTheDocument()
      // The side itself is still there.
      point(captions().querySelector('[data-pulls]')!, 'pointerdown', 0)
      expect(pulls()).toEqual([{ side: 'left', step: 'start' }])

      await send({ type: 'state', state: stateOf('stopped'), clock: CLOCK })
      expect(captions().querySelector('[data-pulls]')).toBeNull()
    })
  })

  describe('clicks where nothing is visible', () => {
    const conversation = { segments: [segment('a', 1, 'Hi', { final: true })] }
    const captions = () => screen.getByRole('group', { name: 'Live captions' })
    const toolbar = () => screen.getByRole('toolbar')
    const transcript = () => screen.getByRole('region', { name: 'Transcript' })
    const opener = () => within(toolbar()).getByRole('button', { name: 'Transcript' })
    const passed = () => captionIpc.requestsTo('ai.interpretation.caption_window.pass_clicks')
    /** Whether a click there would reach the application behind. */
    const passesAt = (target: Element, held = 0) => {
      fireEvent.mouseMove(target, { buttons: held })
      return passed().at(-1) ?? false
    }

    it('pass beside the toolbar and the transcript, and arrive on everything visible', async () => {
      await open(snapshot('running', conversation))
      await userEvent.click(opener())
      expect(passesAt(toolbar().parentElement!)).toBe(true)
      expect(passesAt(opener())).toBe(false)
      expect(passesAt(transcript().parentElement!)).toBe(true)
      expect(passesAt(within(transcript()).getByText('Hi'))).toBe(false)
      expect(passesAt(document.body)).toBe(true)
      expect(passesAt(captions())).toBe(false)
      // Nothing is asked for twice.
      expect(passesAt(opener())).toBe(false)
      expect(passed()).toEqual([true, false, true, false, true, false])
    })

    it('arrive while a button is held, so that a drag can end anywhere', async () => {
      await open(snapshot('running', conversation))
      const beside = toolbar().parentElement!
      expect(passesAt(opener(), 1)).toBe(false)
      expect(passesAt(beside, 1)).toBe(false)
      expect(passesAt(beside)).toBe(true)
    })

    it('arrive while a menu is open, and once the pointer has left', async () => {
      await open(snapshot('running', conversation))
      const beside = toolbar().parentElement!
      expect(passesAt(beside)).toBe(true)
      fireEvent.mouseLeave(document.documentElement)
      expect(passed().at(-1)).toBe(false)

      await userEvent.click(within(toolbar()).getByRole('button', { name: 'Text style' }))
      expect(passesAt(beside)).toBe(false)
      await userEvent.keyboard('{Escape}')
      expect(passesAt(beside)).toBe(true)
    })

    it('arrive again for the next session in the same window', async () => {
      const { unmount } = await open(snapshot('running', conversation))
      expect(passesAt(toolbar().parentElement!)).toBe(true)
      unmount()
      expect(passed()).toEqual([true, false])
    })

    it('never pass on Linux, where the window is as narrow as the open transcript', async () => {
      platform.isLinux = true
      await open(snapshot('running', conversation))
      const width = () =>
        (captionIpc.requestsTo('ai.interpretation.caption_window.set_layout').at(-1) as { width?: number }).width
      expect(width()).toBeUndefined()
      await userEvent.click(opener())
      expect(width()).toBe(560)
      expect(passesAt(transcript().parentElement!)).toBe(false)
      expect(passed()).toEqual([])
      await userEvent.click(opener())
      expect(width()).toBeUndefined()
    })
  })

  describe('transcript', () => {
    const panel = () => screen.queryByRole('region', { name: 'Transcript' })
    const opener = () => screen.getByRole('button', { name: 'Transcript' })
    const entries = () =>
      within(panel()!)
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    const clipboard = () => vi.spyOn(navigator.clipboard, 'writeText')
    const conversation = {
      segments: [
        segment('a', 1, 'Welcome.', { speaker: LIN, translation: zh('欢迎。'), final: true, startMs: 1_000 }),
        segment('b', 1, 'Thanks.', { speaker: GUEST, translation: zh('谢谢。'), final: true, startMs: 65_000 }),
        segment('c', 1, 'And now', { speaker: LIN, startMs: 70_000 })
      ],
      gaps: [
        { fromMs: 20_000, toMs: 20_100, reason: 'connection-lost' as const },
        { fromMs: 30_000, toMs: 35_000, reason: 'connection-lost' as const }
      ]
    }

    it('lists what is finished, with time and speaker, and marks where a second or more is missing', async () => {
      await open(snapshot('running', conversation))
      await userEvent.click(opener())
      expect(opener()).toHaveAttribute('aria-expanded', 'true')
      expect(entries()).toEqual([
        '00:01 LinWelcome.欢迎。',
        '00:30 The connection was lost. 5 s have no captions.',
        '01:05 Speaker 2Thanks.谢谢。'
      ])

      await send({
        type: 'segment',
        segment: segment('c', 2, 'And now?', {
          speaker: LIN,
          translation: zh('现在呢？'),
          final: true,
          startMs: 70_000
        })
      })
      expect(entries().at(-1)).toBe('01:10 LinAnd now?现在呢？')
    })

    it('has the gap that only becomes known after the end', async () => {
      await open(snapshot('running'))
      await send({ type: 'state', state: stateOf('stopped'), clock: CLOCK })
      expect(screen.queryByRole('button', { name: 'Transcript' })).not.toBeInTheDocument()
      await send({ type: 'gap', gap: { fromMs: 7_000, toMs: 9_000, reason: 'audio-lost' } })
      await userEvent.click(opener())
      expect(entries()).toEqual([expect.stringMatching(/^00:07 .*2 s/)])
    })

    it('lists and copies the gaps of both sources, also when they begin together', async () => {
      const reported = vi.spyOn(console, 'error')
      const gap = { fromMs: 2_000, toMs: 5_000, reason: 'audio-lost' } as const
      const user = userEvent.setup()
      const write = clipboard()
      const gaps = [
        { ...gap, missing: 'microphone' as const },
        { ...gap, missing: 'system' as const }
      ]
      await open(snapshot('running', { segments: [segment('a', 1, 'Hi', { final: true })], gaps }))
      await user.click(opener())
      const lines = [
        '00:02 The microphone cut out. 3 s have captions of the computer only.',
        "00:02 The computer's sound cut out. 3 s have captions of the microphone only."
      ]
      expect(entries().slice(1)).toEqual(lines)
      await user.click(screen.getByRole('button', { name: 'Copy transcript' }))
      expect(write.mock.calls[0][0].split('\n\n').slice(1)).toEqual(lines)
      // React complains when two entries have one key.
      expect(reported).not.toHaveBeenCalled()
    })

    it('says that nothing is finished yet, and has nothing to copy', async () => {
      await open(snapshot('running', { segments: [segment('a', 1, 'Wel')] }))
      await userEvent.click(opener())
      expect(screen.getByText('Finished sentences appear here.')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Copy transcript' })).toBeDisabled()
    })

    it('follows its end, but stays where someone reads further up', async () => {
      const resized: ((entries: []) => void)[] = []
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(private readonly callback: (entries: []) => void) {
            resized.push(callback)
          }
          observe() {
            this.callback([])
          }
          unobserve() {}
          disconnect() {}
        }
      )
      await open(snapshot('running', conversation))
      await userEvent.click(opener())
      const list = panel()!.querySelector<HTMLElement>('[tabindex="0"]')!
      Object.defineProperty(list, 'clientHeight', { value: 200 })
      const growTo = (scrollHeight: number) => {
        Object.defineProperty(list, 'scrollHeight', { configurable: true, value: scrollHeight })
        act(() => resized.forEach((callback) => callback([])))
      }
      const scrollTo = (top: number) => {
        list.scrollTop = top
        fireEvent.scroll(list)
      }
      growTo(1_000)
      expect(list.scrollTop).toBe(1_000)

      scrollTo(300)
      growTo(1_200)
      expect(list.scrollTop).toBe(300)

      scrollTo(1_000)
      growTo(1_400)
      expect(list.scrollTop).toBe(1_400)
    })

    it('copies all of it as plain text, whatever the captions show', async () => {
      storedPreferences.values = { 'feature.interpretation.caption.content': 'translation' }
      const user = userEvent.setup()
      const write = clipboard()
      await open(snapshot('running', conversation))
      await user.click(opener())
      await user.click(screen.getByRole('button', { name: 'Copy transcript' }))
      expect(write.mock.calls).toEqual([
        [
          '00:01 Lin\nWelcome.\n欢迎。\n\n00:30 The connection was lost. 5 s have no captions.\n\n01:05 Speaker 2\nThanks.\n谢谢。'
        ]
      ])
      expect(await screen.findByText('Copied')).toBeVisible()
    })

    it('copies the name that a speaker was given in the meantime', async () => {
      const user = userEvent.setup()
      const write = clipboard()
      await open(snapshot('stopped', { segments: conversation.segments.slice(0, 2) }))
      await user.click(opener())
      await send({ type: 'speaker', speaker: { ...GUEST, name: 'Anna', match: 'manual' }, segmentIds: ['b'] })
      await user.click(screen.getByRole('button', { name: 'Copy transcript' }))
      expect(write.mock.calls).toEqual([['00:01 Lin\nWelcome.\n欢迎。\n\n01:05 Anna\nThanks.\n谢谢。']])
    })

    it('says when copying failed', async () => {
      const user = userEvent.setup()
      clipboard().mockRejectedValue(new Error('no clipboard'))
      await open(snapshot('running', conversation))
      await user.click(opener())
      await user.click(screen.getByRole('button', { name: 'Copy transcript' }))
      expect(await screen.findByText('Copy failed')).toBeVisible()
      expect(screen.queryByText('Copied')).not.toBeInTheDocument()
    })

    it('stays open with the toolbar while people work in other windows, and through the end', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) })
      await open(snapshot('running', conversation))
      await user.click(opener())
      await user.pointer({ target: document.body })
      act(() => opener().blur())
      fireEvent.blur(window)
      // Longer than the toolbar introduces itself.
      await act(() => vi.advanceTimersByTimeAsync(5_100))
      expect(panel()).toBeVisible()
      expect(screen.getByRole('toolbar')).toBeVisible()

      await send({ type: 'state', state: stateOf('stopped'), clock: { elapsedMs: 71_000, running: false } })
      expect(panel()).toBeVisible()
      // Nothing is left to finish, so what was said last belongs to it too.
      expect(entries().at(-1)).toBe('01:10 LinAnd now')
    })

    it('opens from the closing card, and hands the focus back when it closes', async () => {
      await open(snapshot('stopped', conversation))
      await userEvent.click(opener())
      expect(entries()).toHaveLength(4)
      act(() => screen.getByRole('button', { name: 'Copy transcript' }).focus())
      await userEvent.keyboard('{Escape}')
      expect(panel()).not.toBeInTheDocument()
      expect(opener()).toHaveFocus()
    })

    it('disappears from the closing card when it is cleared elsewhere', async () => {
      await open(snapshot('stopped', { ...conversation, clock: { elapsedMs: 80_000, running: false } }))
      await userEvent.click(opener())
      expect(entries()).toHaveLength(4)

      await send({ type: 'cleared' })
      expect(within(panel()!).queryByRole('listitem')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Transcript' })).not.toBeInTheDocument()
      // The number of sentences would not be true any more.
      expect(screen.getByText('01:20')).toBeVisible()
      expect(screen.queryByText(/Sentences/)).not.toBeInTheDocument()
    })

    it('is not offered after a session in which nothing was said', async () => {
      await open(snapshot('stopped'))
      expect(screen.queryByRole('button', { name: 'Transcript' })).not.toBeInTheDocument()
    })
  })

  describe('keeping the transcript', () => {
    const KEEP = 'feature.interpretation.transcript.keep'
    const said = { segments: [segment('a', 1, 'Hi.', { final: true })] }
    const question = () => screen.queryByRole('group', { name: 'Keep transcripts on this computer?' })
    /** The main process says whether it could store the session. */
    const store = (problem?: 'disk-full' | 'no-access' | 'unknown', sessionId = SESSION) =>
      MockUseCacheUtils.setSharedCacheValue('interpretation.transcript.result', {
        sessionId,
        ...(problem && { problem })
      })

    it.each([
      { answer: 'Keep', saved: 'on' },
      { answer: "Don't keep", saved: 'off' }
    ])('is asked once a session has ended, until someone answers: $answer', async ({ answer, saved }) => {
      vi.spyOn(document, 'hasFocus').mockReturnValue(true)
      await open(snapshot('running', said))
      expect(question()).toBeNull()
      await send({ type: 'state', state: stateOf('stopped'), clock: CLOCK })
      expect(question()).toHaveTextContent('Otherwise, starting again deletes this text.')
      expect(storedPreferences.values).not.toHaveProperty(KEEP)

      await userEvent.click(within(question()!).getByRole('button', { name: answer }))
      expect(storedPreferences.values).toHaveProperty(KEEP, saved)
      expect(question()).toBeNull()
      // The button is gone, and the arrow keys still move the window.
      expect(screen.getByRole('group', { name: 'Live captions' })).toHaveFocus()
    })

    it('is asked again after the next session while there is no answer', async () => {
      await open(snapshot('stopped', said))
      expect(question()).toBeVisible()
      const sessionId = 'b2a1c6de-0000-4000-8000-000000000002'
      await send({ type: 'state', state: stateOf('starting', { sessionId }), clock: CLOCK })
      expect(question()).toBeNull()
      await send({ type: 'segment', segment: said.segments[0] })
      await send({ type: 'state', state: stateOf('failed', { sessionId, reason: 'connection_lost' }), clock: CLOCK })
      expect(question()).toBeVisible()
    })

    it('is not asked when nothing was said', async () => {
      await open(snapshot('stopped'))
      expect(question()).toBeNull()
      storedPreferences.values = { [KEEP]: 'off' }
      await send({ type: 'state', state: stateOf('stopped'), clock: CLOCK })
      expect(screen.queryByText(/deletes this text/)).toBeNull()
    })

    it('is confirmed once this session is stored', async () => {
      storedPreferences.values = { [KEEP]: 'on' }
      await open(snapshot('running', said))
      act(() => store(undefined, 'an earlier session'))
      await send({ type: 'state', state: stateOf('stopped'), clock: CLOCK })
      expect(question()).toBeNull()
      expect(screen.queryByText('Kept on this computer.')).toBeNull()
      act(() => store())
      expect(screen.getByText('Kept on this computer.')).toBeVisible()
      expect(screen.queryByText(/deletes this text/)).toBeNull()
    })

    it('warns before the text is lost when transcripts are not kept', async () => {
      storedPreferences.values = { [KEEP]: 'off' }
      await open(snapshot('running', said))
      await send({ type: 'state', state: stateOf('failed', { reason: 'connection_lost' }), clock: CLOCK })
      expect(screen.getByText('Not kept. Starting again deletes this text.')).toBeVisible()
      expect(screen.getByRole('alert')).toHaveTextContent('The connection could not be restored.')
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    })

    it.each([
      { problem: 'disk-full', text: /because the disk is full\. Starting again deletes this text\./ },
      { problem: 'no-access', text: /may not write to its folder\. Starting again deletes this text\./ },
      { problem: 'unknown', text: /could not be kept\. Starting again deletes this text\./ }
    ] as const)('says why it failed and tries again: $problem', async ({ problem, text }) => {
      storedPreferences.values = { [KEEP]: 'on' }
      await open(snapshot('running', said))
      await send({ type: 'state', state: stateOf('stopped'), clock: CLOCK })
      act(() => store(problem))
      expect(screen.getByText(text)).toBeVisible()

      captionIpc.answer('ai.interpretation.transcript.retry', () => store())
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(screen.getByText('Kept on this computer.')).toBeVisible()
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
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
      expect(screen.getByRole('slider', { name: 'Width' })).toHaveFocus()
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
      for (let i = 0; i < 3; i++) await user.tab()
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
      const names = [
        phase === 'paused' ? 'Continue' : 'Pause',
        'Stop',
        'Languages',
        'Text to show',
        'Read translations aloud',
        'Text style',
        'Transcript'
      ]
      const buttons = within(toolbar()!).getAllByRole('button')
      expect(buttons.map((element) => element.getAttribute('aria-label')?.split(':')[0])).toEqual(names)
      expect(names.filter((_, index) => (buttons[index] as HTMLButtonElement).disabled)).toEqual(disabled)
    })

    it.each(['starting', 'running', 'switching', 'paused', 'reconnecting', 'stopping'] as const)(
      'says that the audio stays here while %s',
      async (phase) => {
        await open(snapshot(phase, { state: { reason: 'user' } }))
        expect(toolbar()).toHaveTextContent('Audio stays on this computer')
        expect(screen.getAllByText(/audio/i)).toHaveLength(1)
      }
    )

    describe('with a cloud engine', () => {
      const CLOUD = { id: 'cloud', name: 'Engine', kind: 'cloud', service: 'Example Cloud', providerId: 'example' }
      const SENT = 'Audio is sent to Example Cloud'
      const NOT_SENT = 'No audio is being sent'
      const visible = { selector: '[aria-hidden]' }
      const read = { selector: '.sr-only' }

      it.each(['starting', 'running', 'switching', 'reconnecting', 'stopping'] as const)(
        'names who receives the audio for as long as the session is %s',
        async (phase) => {
          await openWithTimers(snapshot(phase, { state: { engine: CLOUD } }))
          expect(screen.getByText(SENT, read)).toBeInTheDocument()
          expect(toolbar()).not.toHaveTextContent('Example Cloud')

          await act(() => vi.advanceTimersByTimeAsync(600_000))
          expect(toolbar()).not.toBeInTheDocument()
          expect(screen.getByText('Example Cloud', visible)).toBeVisible()
          expect(screen.getByText(SENT, read)).toBeInTheDocument()
        }
      )

      it('says that nothing is sent while paused, and names the service again afterwards', async () => {
        await open(snapshot('running', { state: { engine: CLOUD } }))
        await send({ type: 'state', state: stateOf('paused', { reason: 'user', engine: CLOUD }), clock: CLOCK })
        expect(screen.getByText(NOT_SENT, read)).toBeInTheDocument()
        expect(screen.queryByText(/Example Cloud/)).not.toBeInTheDocument()

        await send({ type: 'state', state: stateOf('running', { engine: CLOUD }), clock: CLOCK })
        expect(screen.getByText(SENT, read)).toBeInTheDocument()
        expect(screen.queryByText(NOT_SENT)).not.toBeInTheDocument()
      })

      it('explains the crossed-out cloud, which has no room for words in a narrow window', async () => {
        const { user } = await openWithTimers(snapshot('paused', { state: { reason: 'user', engine: CLOUD } }))
        await user.hover(screen.getByText(NOT_SENT, read))
        await act(() => vi.advanceTimersByTimeAsync(1_000))
        expect(screen.getByRole('tooltip')).toHaveTextContent(NOT_SENT)
      })

      it('calls a demo a demo, because it hears no audio', async () => {
        await open(snapshot('running', { state: { engine: { ...CLOUD, demo: 'conversation' } } }))
        expect(screen.getByText('Demo engine in the cloud', read)).toBeInTheDocument()
        expect(screen.queryByText(/Example Cloud/)).not.toBeInTheDocument()
      })

      it('says nothing about audio once the session has ended', async () => {
        await open(snapshot('running', { state: { engine: CLOUD } }))
        await send({ type: 'state', state: stateOf('stopped', { engine: CLOUD }), clock: CLOCK })
        expect(screen.queryByText(/Example Cloud|No audio/)).not.toBeInTheDocument()
      })

      it.each(['key_required', 'key_invalid', 'provider_unsupported'])(
        'leads to the settings of its provider for %s',
        async (reason) => {
          await open(snapshot('failed', { state: { reason, engine: CLOUD } }))
          await userEvent.click(screen.getByRole('button', { name: 'Open provider settings' }))
          expect(captionIpc.requestsTo('navigation.open_route_in_main')).toEqual([
            { path: '/settings/provider?id=example' }
          ])
        }
      )

      it.each([
        ['another reason', { reason: 'connection_lost', engine: CLOUD }],
        ['an engine without a provider', { reason: 'key_required', engine: { ...CLOUD, providerId: undefined } }]
      ])('does not offer these settings for %s', async (_name, state) => {
        await open(snapshot('failed', { state }))
        expect(screen.getByRole('button', { name: 'Start again' })).toBeVisible()
        expect(screen.queryByRole('button', { name: 'Open provider settings' })).not.toBeInTheDocument()
      })
    })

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

    it('turns reading aloud on and off while the session goes on', async () => {
      await open(snapshot('running'))
      const voice = () => button('Read translations aloud')
      for (const enabled of [true, false]) {
        expect(voice()).toHaveAttribute('aria-pressed', String(!enabled))
        await userEvent.click(voice())
        expect(voice()).toHaveAttribute('aria-pressed', String(enabled))
        expect(storedPreferences.values['feature.interpretation.spoken.enabled']).toBe(enabled)
      }
      expect(captionIpc.requestsTo('ai.interpretation.session.stop')).toEqual([])
    })

    it.each([
      [false, {}, 'The voice is off'],
      [false, { problem: { reason: 'output-unavailable' } }, 'The voice is off'],
      [true, {}, 'The voice is on'],
      [true, { waitingForPause: true }, 'The voice is waiting for a pause'],
      [true, { problem: { reason: 'output-unavailable' } }, 'The chosen output is not connected'],
      [true, { problem: { reason: 'hears-own-sound' } }, 'Nothing is read aloud']
    ] as const)('says whether the voice is heard (on: %s, state: %j)', async (enabled, state, text) => {
      storedPreferences.values = { 'feature.interpretation.spoken.enabled': enabled }
      captionIpc.answer('ai.interpretation.spoken.get_state', () => state)
      const { user } = await openWithTimers(snapshot('running'))
      await user.hover(button('Read translations aloud'))
      await act(() => vi.advanceTimersByTimeAsync(600))
      expect(screen.getByRole('tooltip')).toHaveTextContent(text)
    })

    it('moves between its buttons with the arrow keys and leaves the window where it is', async () => {
      await open(snapshot('running'))
      act(() => button('Pause').focus())
      await userEvent.keyboard('{ArrowRight}')
      expect(button('Stop')).toHaveFocus()
      await userEvent.keyboard('{ArrowLeft}{ArrowLeft}')
      expect(button('Transcript')).toHaveFocus()
      expect(captionIpc.requestsTo('ai.interpretation.caption_window.move_by')).toEqual([])
    })

    it('makes room before a menu opens, and gives it back after it has closed', async () => {
      const answers: ((placement: object) => void)[] = []
      await open(snapshot('running'))
      const [strip] = strips()
      captionIpc.answer(
        'ai.interpretation.caption_window.set_layout',
        () => new Promise((resolve) => answers.push(resolve))
      )
      const placeAll = () =>
        act(async () =>
          answers.splice(0).forEach((answer, index, all) =>
            answer({
              stripSide: 'above',
              stripHeight: strips().at(index - all.length),
              maxCaptionHeight: 500,
              widthPercent: 64
            })
          )
        )
      await userEvent.hover(button('Text to show'))
      await placeAll()
      await userEvent.click(button('Text to show'))
      const roomForMenu = strips().at(-1)!
      expect(roomForMenu).toBeGreaterThan(strip)
      // The room for a tooltip is not enough for a menu.
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()

      await placeAll()
      expect(screen.getByRole('menu')).toBeVisible()
      await userEvent.keyboard('{Escape}')
      await waitFor(() => expect(strips().at(-1)).toBeLessThan(roomForMenu))
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    })

    it('explains a button with a tooltip on hover and keyboard focus, and makes room for it first', async () => {
      const { user } = await openWithTimers(snapshot('running'))
      const [strip] = strips()
      expect(strips()).toEqual([strip])
      await user.hover(button('Stop'))
      expect(strips().at(-1)).toBeGreaterThan(strip)
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
      await act(() => vi.advanceTimersByTimeAsync(600))
      expect(screen.getByRole('tooltip')).toHaveTextContent('Stop')

      await user.unhover(button('Stop'))
      for (let i = 0; i < 2; i++) {
        await user.keyboard('{Tab}')
        expect(document.activeElement).toHaveAccessibleName()
      }
      await user.keyboard('{Tab}')
      expect(button('Pause')).toHaveFocus()
      await waitFor(() => expect(screen.getByRole('tooltip')).toHaveTextContent('Pause'))
      expect(toolbar()!.querySelector('[title]')).toBeNull()
    })

    it('gives the room for tooltips back when the toolbar hides', async () => {
      const { user } = await openWithTimers(snapshot('running'))
      const [strip] = strips()
      await user.hover(button('Stop'))
      await introductionOver()
      expect(strips().at(-1)).toBeGreaterThan(strip)
      await user.pointer({ target: document.body })
      expect(toolbar()).not.toBeInTheDocument()
      expect(strips().at(-1)).toBe(strip)
    })

    it('closes a menu when another window takes over', async () => {
      await open(snapshot('running'))
      await userEvent.click(button('Text style'))
      expect(await screen.findByRole('dialog', { name: 'Text style' })).toBeVisible()
      fireEvent.blur(window)
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    })

    describe('languages', () => {
      const field = (name: string) => screen.findByLabelText(new RegExp(`^${name}: `))
      const choose = async (user: typeof userEvent, name: string, language: string) => {
        await user.click(await field(name))
        await user.click(await screen.findByRole('option', { name: language }))
      }
      const requested = () =>
        captionIpc
          .requestsTo('ai.interpretation.session.set_directions')
          .map((input) => (input as { directions: { source: string; target: string }[] }).directions)
          .map((directions) => directions.map(({ source, target }) => `${source}>${target}`).join(' '))
      const both = [
        { source: 'zh', target: 'en' },
        { source: 'en', target: 'zh' }
      ]

      it('offers each language of this engine once per side', async () => {
        await open(snapshot('running'))
        await userEvent.click(button('Languages: English → Chinese'))
        expect(await field('Spoken language')).toHaveAccessibleName('Spoken language: English')
        expect(await field('Translate into')).toHaveAccessibleName('Translate into: Chinese')
        await userEvent.click(await field('Spoken language'))
        expect((await screen.findAllByRole('option')).map((option) => option.textContent)).toEqual([
          'English',
          'Japanese',
          'Chinese'
        ])
        await userEvent.keyboard('{Escape}')
        await userEvent.click(await field('Translate into'))
        expect((await screen.findAllByRole('option')).map((option) => option.textContent)).toEqual([
          'Chinese',
          'English'
        ])
      })

      it('changes one language of the session and keeps the other', async () => {
        await open(snapshot('running'))
        await userEvent.click(button(/^Languages/))
        await choose(userEvent, 'Spoken language', 'Japanese')
        expect(captionIpc.requestsTo('ai.interpretation.session.set_directions')).toEqual([
          { sessionId: SESSION, directions: [{ source: 'ja', target: 'zh' }] }
        ])
        // The next session starts with them.
        await waitFor(() =>
          expect(storedPreferences.read('feature.interpretation.languages')).toEqual({
            first: 'ja',
            second: 'zh',
            twoWay: false
          })
        )
      })

      it('finds one of many languages with the keyboard, and keeps the panel open', async () => {
        const many = ['zh', 'en', 'ja', 'ko', 'de', 'fr', 'es', 'pt', 'it', 'ru', 'ar']
        const directions = many.flatMap((source) =>
          many.filter((target) => target !== source).map((target) => ({ source, target }))
        )
        captionIpc.answer('ai.interpretation.engine.list', () => [{ id: 'engine', languages: directions }])
        await open(snapshot('running'))
        await userEvent.click(button(/^Languages/))
        const spoken = await field('Spoken language')
        await userEvent.click(spoken)
        expect(await screen.findByPlaceholderText('Search')).toHaveFocus()
        await userEvent.keyboard('{Escape}')
        expect(screen.queryByPlaceholderText('Search')).not.toBeInTheDocument()
        expect(screen.getByRole('dialog', { name: 'Languages' })).toBeVisible()
        expect(spoken).toHaveFocus()

        await userEvent.keyboard('{Enter}port{Enter}')
        expect(requested()).toEqual(['pt>zh'])
      })

      it('swaps the two languages, but only when the engine can', async () => {
        await open(snapshot('running'))
        await userEvent.click(button(/^Languages/))
        await userEvent.click(await screen.findByRole('button', { name: 'Swap' }))
        expect(requested()).toEqual(['zh>en'])

        const directions = [{ source: 'ja', target: 'zh' }]
        await send({ type: 'state', state: stateOf('running', { directions }), clock: CLOCK })
        expect(screen.getByRole('button', { name: 'Swap' })).toBeDisabled()
        expect(screen.getByRole('switch', { name: 'Both directions' })).toBeDisabled()
      })

      it('turns the second direction on and off', async () => {
        await open(snapshot('running'))
        await userEvent.click(button(/^Languages/))
        const twoWay = await screen.findByRole('switch', { name: 'Both directions' })
        expect(twoWay).not.toBeChecked()
        await userEvent.click(twoWay)
        await send({ type: 'state', state: stateOf('running', { directions: both }), clock: CLOCK })
        expect(twoWay).toBeChecked()
        expect(button('Languages: Chinese ⇄ English')).toBeVisible()
        // Either language may be spoken, so there is nothing to swap.
        expect(screen.queryByRole('button', { name: 'Swap' })).not.toBeInTheDocument()
        await userEvent.click(twoWay)
        expect(requested()).toEqual(['en>zh zh>en', 'zh>en'])
      })

      it('keeps the menu and the focus during the change, without another choice', async () => {
        await open(snapshot('running'))
        await userEvent.click(button(/^Languages/))
        const swap = await screen.findByRole('button', { name: 'Swap' })
        await userEvent.click(swap)
        await send({ type: 'state', state: stateOf('switching'), clock: CLOCK })
        expect(swap).toHaveFocus()

        await userEvent.click(swap)
        await userEvent.click(screen.getByRole('switch', { name: 'Both directions' }))
        await userEvent.click(await field('Spoken language'))
        for (const option of await screen.findAllByRole('option')) expect(option).toHaveAttribute('data-disabled')
        expect(requested()).toEqual(['zh>en'])
      })
    })

    it('says why the languages did not change', async () => {
      const { user } = await openWithTimers(snapshot('running', { segments: [segment('a', 1, 'Hi', { final: true })] }))
      captionIpc.answer('ai.interpretation.session.set_directions', () => {
        throw new IpcError(interpretationErrorCodes.language_unsupported, 'no')
      })
      await user.click(button(/^Languages/))
      await user.click(await screen.findByRole('button', { name: 'Swap' }))
      expect(status()).toBe(i18n.t('interpretation.error.language_unsupported'))
      expect(storedPreferences.read('feature.interpretation.languages')).toMatchObject({ first: 'zh', second: 'en' })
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

    it.each([
      ['with a background', 74],
      ['without a background', 0]
    ])('says that it listens until there is something to show in the chosen language, %s', async (_, opacity) => {
      storedPreferences.values = {
        'feature.interpretation.caption.content': 'translation',
        'feature.interpretation.caption.background_opacity': opacity
      }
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
        'feature.interpretation.caption.translation_color': '',
        'feature.interpretation.caption.original_color': '',
        'feature.interpretation.caption.background_color': '',
        'feature.interpretation.caption.text_opacity': 100,
        'feature.interpretation.caption.font_size': 40
      })
      expect(screen.getByRole('radio', { name: 'None' })).toBeChecked()
    })

    it('draws the captions in the stored font and colours, and a preset leads back', async () => {
      storedPreferences.values = {
        'feature.interpretation.caption.font': 'kai',
        'feature.interpretation.caption.translation_color': '#ffe45c',
        'feature.interpretation.caption.original_color': '#bfe3ff',
        'feature.interpretation.caption.edge': 'shadow'
      }
      await open(snapshot('running', { segments: [segment('a', 1, 'Hi', { translation: zh('嗨') })] }))
      const shown = (text: string) => within(screen.getByRole('listitem')).getByText(text)
      expect(shown('嗨')).toHaveStyle({ color: '#ffe45c' })
      expect(shown('Hi')).toHaveStyle({ color: '#bfe3ff' })
      expect(shown('嗨').style.fontFamily).toContain('KaiTi')
      expect(shown('嗨').style.textShadow).not.toBe('')

      await userEvent.click(button('Text style'))
      const dark = await screen.findByRole('radio', { name: 'Dark' })
      expect(dark).not.toBeChecked()
      await userEvent.click(dark)
      expect(dark).toBeChecked()
      expect(shown('嗨')).toHaveStyle({ color: '#ffffff' })
      expect(shown('嗨').style.fontFamily).toContain('KaiTi')
    })

    it('makes the text smaller and larger in steps, up to the limits', async () => {
      storedPreferences.values = { 'feature.interpretation.caption.font_size': 65 }
      await open(snapshot('running'))
      await userEvent.click(button('Text style'))
      const size = () => storedPreferences.read('feature.interpretation.caption.font_size')
      const larger = await screen.findByRole('button', { name: 'Larger text' })
      await userEvent.click(larger)
      expect(size()).toBe(69)
      expect(larger).toBeEnabled()
      await userEvent.click(larger)
      expect(size()).toBe(72)
      expect(larger).toBeDisabled()
      await userEvent.click(screen.getByRole('button', { name: 'Smaller text' }))
      expect(size()).toBe(68)
    })

    it('goes back to the default style, width and place, but not to other text', async () => {
      storedPreferences.values = {
        'feature.interpretation.caption.preset': 'light',
        'feature.interpretation.caption.content': 'translation',
        'feature.interpretation.caption.font': 'kai',
        'feature.interpretation.caption.edge': 'shadow',
        'feature.interpretation.caption.translation_color': '#ffe45c',
        'feature.interpretation.caption.original_color': '#bfe3ff',
        'feature.interpretation.caption.background_color': '#12324a',
        'feature.interpretation.caption.font_size': 60,
        'feature.interpretation.caption.lines': 4,
        'feature.interpretation.caption.text_opacity': 60,
        'feature.interpretation.caption.background_opacity': 10
      }
      await open(snapshot('running', { segments: [segment('a', 1, 'Hi', { translation: zh('嗨') })] }))
      await userEvent.click(button('Text style'))
      await userEvent.click(await screen.findByRole('button', { name: 'Reset to default' }))
      const caption = 'feature.interpretation.caption'
      expect(storedPreferences.values).toEqual({
        ...Object.fromEntries(
          // The main process stores the width together with the place.
          Object.entries(DefaultPreferences.default).filter(
            ([key]) => key.startsWith(caption) && key !== `${caption}.width`
          )
        ),
        [`${caption}.content`]: 'translation'
      })
      expect(captionIpc.requestsTo('ai.interpretation.caption_window.set_place')).toEqual([{ box: null, width: null }])
      expect(within(screen.getByRole('listitem')).getByText('嗨')).toHaveStyle({ color: '#ffffff', fontSize: '28px' })
      expect(screen.getByRole('radio', { name: 'Dark' })).toBeChecked()
    })

    it('opens the captions page of the plugin while the session goes on', async () => {
      await open(snapshot('running'))
      await userEvent.click(button('Text style'))
      await userEvent.click(await screen.findByRole('button', { name: 'More settings' }))
      expect(captionIpc.requestsTo('navigation.open_route_in_main')).toEqual([
        { path: '/app/marketplace/plugins/cherry.live-interpreter/captions' }
      ])
      const toSession = captionIpc.requests.filter(([name]) => name.startsWith('ai.interpretation.session.'))
      expect(toSession.map(([name]) => name)).toEqual(['ai.interpretation.session.get_snapshot'])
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
