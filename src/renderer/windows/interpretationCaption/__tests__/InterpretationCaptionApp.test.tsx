import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import {
  captionIpc,
  CLOCK,
  segment,
  snapshot,
  stateOf,
  storedPreferences
} from '@renderer/components/interpretation/__tests__/captionFixtures'
import { fakeAudio } from '@renderer/components/interpretation/spoken/__tests__/fakeAudio'
import i18n from '@renderer/i18n/resolver'

vi.mock(
  '@renderer/ipc',
  async () => (await import('@renderer/components/interpretation/__tests__/captionFixtures')).captionIpc.module
)
vi.unmock('@cherrystudio/ui')
vi.unmock('@data/PreferenceService')
vi.unmock('@data/hooks/usePreference')
vi.stubGlobal('api', { preference: storedPreferences.api })

const { default: InterpretationCaptionApp } = await import('../InterpretationCaptionApp')
const { preferenceService } = await import('@data/PreferenceService')

const CAPTION = '我们去学校。'
const reports = () => captionIpc.requestsTo('ai.interpretation.spoken.report')
const captions = () => screen.queryAllByRole('listitem').map(({ textContent }) => textContent)
const SHOWN = [`We go to the school.${CAPTION}`]
const event = (payload: object) =>
  act(async () => captionIpc.emit('ai.interpretation.session_event', { clock: CLOCK, ...payload }))
const read = (readingId: string) =>
  act(async () => captionIpc.emit('ai.interpretation.spoken.requested', { readingId, audio: new Uint8Array(8) }))

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  captionIpc.reset()
  storedPreferences.values = { 'app.language': 'en-US' }
  preferenceService.clearCache()
  // As the window does before it shows anything.
  await preferenceService.preload(['app.language', 'ui.theme_mode'])
  fakeAudio.install()
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  captionIpc.answer('ai.interpretation.engine.list', () => [])
  captionIpc.answer('ai.interpretation.capture.attach', async () => [])
  captionIpc.answer('ai.interpretation.microphone.get_state', () => ({ permission: 'granted', capture: 'on' }))
  captionIpc.answer('ai.interpretation.system_sound.get_state', () => ({
    supported: true,
    permission: 'unknown',
    capture: 'off'
  }))
  captionIpc.answer('ai.interpretation.caption_window.set_layout', () => ({
    stripSide: 'above',
    stripHeight: 0,
    maxCaptionHeight: 500
  }))
  captionIpc.answer('ai.interpretation.session.get_snapshot', () =>
    snapshot('running', {
      segments: [
        segment('1', 1, 'We go to the school.', {
          final: true,
          translation: { lang: 'zh', settled: CAPTION, tentative: '' }
        })
      ]
    })
  )
  render(<InterpretationCaptionApp />)
  await waitFor(() => expect(captions()).toEqual(SHOWN))
  await waitFor(() => expect(reports()).toEqual([{ type: 'output', deviceId: 'speakers' }]))
})

afterEach(cleanup)

it('plays translations next to the captions, which stay when one cannot be played', async () => {
  fakeAudio.decoding = Promise.reject(new DOMException('broken', 'EncodingError'))
  await read('broken')
  expect(reports()[1]).toEqual({ type: 'failed', readingId: 'broken' })
  expect(captions()).toEqual(SHOWN)

  fakeAudio.decoding = Promise.resolve()
  await read('fine')
  expect(fakeAudio.heard()).toHaveLength(1)
})

it('plays the next session in the same page', async () => {
  await event({ type: 'state', sequence: 2, state: stateOf('stopped') })
  await event({ type: 'state', sequence: 3, state: stateOf('starting', { sessionId: 'next' }) })
  await event({ type: 'state', sequence: 4, state: stateOf('running', { sessionId: 'next' }) })
  await read('next')
  expect(fakeAudio.heard()).toHaveLength(1)
})

it('is silent and says so when an error page replaces the captions', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await read('one')
  expect(fakeAudio.heard()).toHaveLength(1)

  // A caption without a text breaks the page.
  await event({ type: 'segment', sequence: 2, segment: { ...segment('2', 1, ''), source: undefined } })
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(captions()).toEqual([])
  expect(fakeAudio.heard()).toEqual([])
  expect(reports().at(-1)).toEqual({ type: 'closed' })
})
