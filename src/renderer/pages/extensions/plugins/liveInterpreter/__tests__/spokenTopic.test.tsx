import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  captionIpc,
  segment,
  SESSION,
  snapshot,
  stateOf,
  storedPreferences
} from '@renderer/components/interpretation/__tests__/captionFixtures'
import { fakeAudio } from '@renderer/components/interpretation/spoken/__tests__/fakeAudio'
import i18n from '@renderer/i18n/resolver'
import { voiceService } from '@renderer/services/voice'
import type { SpokenTranslationState, SpokenVoiceList, SpokenVoiceOption } from '@shared/ai/interpretation'
import { APPLE_TTS_MODEL_ID, KOKORO_TTS_MODEL_ID, WINDOWS_TTS_MODEL_ID } from '@shared/ai/localVoice'
import { interpretationErrorCodes } from '@shared/ipc/errors/interpretation'
import { IpcError } from '@shared/ipc/errors/IpcError'

vi.mock(
  '@renderer/ipc',
  async () => (await import('@renderer/components/interpretation/__tests__/captionFixtures')).captionIpc.module
)
const platformFixture = vi.hoisted(() => ({ platform: 'darwin' }))
vi.mock('@renderer/utils/platform', () => ({
  get platform() {
    return platformFixture.platform
  },
  get isMac() {
    return platformFixture.platform === 'darwin'
  },
  get isWin() {
    return platformFixture.platform === 'win32'
  },
  isLinux: false
}))
vi.unmock('@cherrystudio/ui')
vi.unmock('@data/PreferenceService')
vi.unmock('@data/hooks/usePreference')
vi.stubGlobal('api', { preference: storedPreferences.api })

const { preferenceService } = await import('@data/PreferenceService')
const { SpokenTopic } = await import('../SpokenTopic')

const ENABLED = 'feature.interpretation.spoken.enabled'
const VOICES = 'feature.interpretation.spoken.voices'
const DEVICE = 'feature.interpretation.spoken.device_id'
const HEADPHONES = 'feature.interpretation.spoken.headphones'
const LANGUAGES = 'feature.interpretation.languages'
const SILENT_MICROPHONE = /the microphone is silent, and what people say then is lost/
const SYSTEM_SOUND = /can't be read aloud together with system sound/

const voice = (name: string, locale: string, modelId: string = APPLE_TTS_MODEL_ID): SpokenVoiceOption => ({
  modelId,
  voice: name.toLowerCase(),
  name,
  locale
})
const TINGTING = voice('Tingting', 'zh-CN')
const MEIJIA = voice('Meijia', 'zh-TW')
const KOKORO = voice('Xiaobei', 'zh-CN', KOKORO_TTS_MODEL_ID)
const SAMANTHA = voice('Samantha', 'en-US')

let voices: Record<string, SpokenVoiceList>
const read = (key: Parameters<typeof storedPreferences.read>[0]) => storedPreferences.read(key)
const samples = () => captionIpc.requestsTo('ai.interpretation.spoken.sample')
const toggle = (name: string) => screen.findByRole('switch', { name })
const voiceOf = (language: string) => screen.findByRole('combobox', { name: `Voice for ${language}` })
const listen = (language: string) => screen.findByRole('button', { name: `Listen to a sample: ${language}` })
const option = (name: string) => screen.findByRole('option', { name })
const spoken = (state: SpokenTranslationState) =>
  act(async () => captionIpc.emit('ai.interpretation.spoken.state_changed', state))

let sequence = 1
const session = (phase: Parameters<typeof stateOf>[0], rest: object = {}) =>
  act(async () =>
    captionIpc.emit('ai.interpretation.session_event', {
      type: 'state',
      sequence: ++sequence,
      state: stateOf(phase, rest),
      clock: { elapsedMs: 0, running: true }
    })
  )

function open(preferences: typeof storedPreferences.values = {}) {
  storedPreferences.values = { [LANGUAGES]: { first: 'en', second: 'zh', twoWay: true }, ...preferences }
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <SpokenTopic />
    </SWRConfig>
  )
}

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  platformFixture.platform = 'darwin'
  fakeAudio.install()
  preferenceService.clearCache()
  captionIpc.reset()
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.scrollIntoView = vi.fn()
  voices = {
    zh: { defaultSpeechModelId: APPLE_TTS_MODEL_ID, standard: TINGTING, voices: [TINGTING, MEIJIA, KOKORO] },
    en: { defaultSpeechModelId: APPLE_TTS_MODEL_ID, standard: SAMANTHA, voices: [SAMANTHA] }
  }
  captionIpc.answer('ai.interpretation.engine.list', () => [])
  captionIpc.answer('ai.interpretation.engine.list_models', () => [])
  captionIpc.answer('ai.interpretation.session.get_snapshot', () => ({
    ...snapshot('running'),
    state: { phase: 'idle' }
  }))
  captionIpc.answer('ai.interpretation.spoken.get_state', () => ({}))
  captionIpc.answer('ai.interpretation.spoken.list_voices', (input) => voices[(input as { language: string }).language])
  captionIpc.answer('ai.interpretation.spoken.sample', () => ({ audio: new Uint8Array(8) }))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('the switch', () => {
  it('warns about the silent microphone as soon as reading is on, until the output is marked as headphones', async () => {
    open()
    expect(await toggle('Read translations aloud')).not.toBeChecked()
    expect(screen.queryByText(SILENT_MICROPHONE)).toBeNull()
    await userEvent.click(await toggle('Read translations aloud'))
    await waitFor(() => expect(read(ENABLED)).toBe(true))
    expect(await screen.findByText(SILENT_MICROPHONE)).toBeVisible()

    await userEvent.click(await toggle('These are headphones'))
    await waitFor(() => expect(read(HEADPHONES)).toEqual(['speakers']))
    expect(screen.queryByText(SILENT_MICROPHONE)).toBeNull()

    // The mark belongs to that device alone.
    await userEvent.click(screen.getByRole('radio', { name: 'Headset' }))
    expect(await screen.findByText(SILENT_MICROPHONE)).toBeVisible()
    expect(await toggle('These are headphones')).not.toBeChecked()
  })

  it('says why nothing is read in a session with system sound, instead of speaking about the microphone', async () => {
    open({ [ENABLED]: true })
    await screen.findByText(SILENT_MICROPHONE)
    await spoken({ problem: { reason: 'hears-own-sound' } })
    expect(screen.getByRole('alert')).toHaveTextContent(SYSTEM_SOUND)
    expect(screen.queryByText(SILENT_MICROPHONE)).toBeNull()
    await spoken({})
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows the sentence that is being read, and never one of another session', async () => {
    const translation = { lang: 'zh', settled: '你好', tentative: '' }
    captionIpc.answer('ai.interpretation.session.get_snapshot', () =>
      snapshot('running', { segments: [segment('one', 1, 'Hello', { final: true, translation })] })
    )
    open({ [ENABLED]: true })
    await screen.findByText(SILENT_MICROPHONE)
    await spoken({ reading: { sessionId: 'another', segmentId: 'one', fromMs: 0 } })
    expect(screen.queryByText('你好')).toBeNull()
    await spoken({ reading: { sessionId: SESSION, segmentId: 'one', fromMs: 0 } })
    expect(screen.getByText('你好')).toBeVisible()
    await spoken({ reading: { sessionId: SESSION, segmentId: 'one', fromMs: 0, toMs: 2_000 } })
    expect(screen.queryByText('你好')).toBeNull()
  })

  it.each([
    [{ reason: 'voice-failed', language: 'zh' } as const, 'A sentence in Chinese could not be read aloud.'],
    [{ reason: 'not-played' } as const, 'A translation could not be played.']
  ])('names a problem with a sentence: $reason', async (problem, text) => {
    open({ [ENABLED]: true })
    await screen.findByText(SILENT_MICROPHONE)
    await spoken({ problem })
    expect(screen.getByRole('alert')).toHaveTextContent(text)
  })
})

describe('voices', () => {
  it('offers the languages that are translated into, each with its own voices', async () => {
    open({ [LANGUAGES]: { first: 'en', second: 'zh', twoWay: false } })
    await userEvent.click(await voiceOf('Chinese'))
    expect(await option('System voice (Tingting)')).toBeVisible()
    expect(await option('Meijia · Taiwan')).toBeVisible()
    expect(screen.getByText('Kokoro v1.1 (Chinese + English)')).toBeVisible()
    expect(screen.queryByText('Samantha')).toBeNull()
    await userEvent.click(await option('Xiaobei · China'))
    await waitFor(() => expect(read(VOICES)).toEqual({ zh: { modelId: KOKORO_TTS_MODEL_ID, voice: 'xiaobei' } }))
    expect(screen.queryByRole('combobox', { name: 'Voice for English' })).toBeNull()
  })

  it('leaves a language unread, and goes back to the voice of the system', async () => {
    const chosen = { modelId: APPLE_TTS_MODEL_ID, voice: 'samantha' }
    open({ [VOICES]: { en: chosen } })
    await userEvent.click(await voiceOf('Chinese'))
    await userEvent.click(await option("Don't read aloud"))
    await waitFor(() => expect(read(VOICES)).toEqual({ en: chosen, zh: null }))
    expect(await listen('Chinese')).toBeDisabled()

    await userEvent.click(screen.getByRole('button', { name: 'Reset to default: Chinese' }))
    await waitFor(() => expect(read(VOICES)).toEqual({ en: chosen }))
  })

  it('explains how to add a voice where the system has none, and opens its page', async () => {
    const openSettings = vi.spyOn(voiceService, 'openSystemVoiceSettings').mockResolvedValue()
    voices.zh = { defaultSpeechModelId: APPLE_TTS_MODEL_ID, voices: [] }
    open()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('The system has no voice for Chinese')
    expect(alert).toHaveTextContent('download a Chinese voice')
    expect(await listen('Chinese')).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Open system voice settings' }))
    expect(openSettings).toHaveBeenCalledOnce()
  })

  it('opens Windows speech settings when native voices are supported', async () => {
    platformFixture.platform = 'win32'
    const openSettings = vi.spyOn(voiceService, 'openSystemVoiceSettings').mockResolvedValue()
    voices.zh = { defaultSpeechModelId: WINDOWS_TTS_MODEL_ID, voices: [] }
    open()
    expect(await screen.findByRole('alert')).toHaveTextContent('choose “Add voices”')
    await userEvent.click(screen.getByRole('button', { name: 'Open system voice settings' }))
    expect(openSettings).toHaveBeenCalledOnce()
    expect(captionIpc.requestsTo('navigation.open_route_in_main')).toEqual([])
  })

  it.each([
    { scenario: 'the Windows ARM64 default is missing', defaultSpeechModelId: KOKORO_TTS_MODEL_ID, choice: undefined },
    {
      scenario: 'downloadable Kokoro was removed on Windows x64',
      defaultSpeechModelId: WINDOWS_TTS_MODEL_ID,
      choice: { modelId: KOKORO_TTS_MODEL_ID, voice: KOKORO.voice }
    }
  ])('opens Cherry Local Models when $scenario', async ({ defaultSpeechModelId, choice }) => {
    platformFixture.platform = 'win32'
    const openSettings = vi.spyOn(voiceService, 'openSystemVoiceSettings').mockResolvedValue()
    const windowsVoice = voice('Windows voice', 'zh-CN', WINDOWS_TTS_MODEL_ID)
    voices.zh = choice
      ? { defaultSpeechModelId, standard: windowsVoice, voices: [windowsVoice] }
      : { defaultSpeechModelId, voices: [] }
    open(choice ? { [VOICES]: { zh: choice } } : {})
    expect(await screen.findByRole('alert')).toHaveTextContent('settings for local models')
    expect(await listen('Chinese')).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Local Models' }))
    expect(captionIpc.requestsTo('navigation.open_route_in_main')).toEqual([{ path: '/settings/local-models' }])
    expect(openSettings).not.toHaveBeenCalled()
  })

  it('says that a chosen voice is missing instead of showing another one', async () => {
    open({ [VOICES]: { zh: { modelId: APPLE_TTS_MODEL_ID, voice: 'deleted' } } })
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer on this computer')
    expect(await voiceOf('Chinese')).toHaveTextContent('The chosen voice is missing')
  })

  it('offers retry when voice lookup fails and restores the preview when the lookup succeeds', async () => {
    let failed = true
    captionIpc.answer('ai.interpretation.spoken.list_voices', (input) => {
      const { language } = input as { language: string }
      if (language === 'zh' && failed) throw new IpcError(interpretationErrorCodes.engine_failed, 'engine_failed')
      return voices[language]
    })
    open()
    expect(await voiceOf('Chinese')).toHaveTextContent('System voice')
    expect(await screen.findByRole('alert')).toHaveTextContent('The voice operation failed.')
    expect(screen.queryByRole('button', { name: 'Open system voice settings' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Local Models' })).toBeNull()
    expect(await listen('Chinese')).toBeDisabled()

    failed = false
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(await voiceOf('Chinese')).toHaveTextContent('System voice (Tingting)')
    await userEvent.click(await listen('Chinese'))
    await waitFor(() => expect(fakeAudio.heard()).toHaveLength(1))
    expect(samples()).toEqual([{ language: 'zh', text: '译文会用这个声音读出来。' }])
  })
})

describe('the sample', () => {
  it('speaks the language itself, on the chosen device and at the chosen volume', async () => {
    open({ [DEVICE]: 'headset', 'feature.interpretation.spoken.volume': 40 })
    await userEvent.click(await listen('Chinese'))
    await waitFor(() => expect(fakeAudio.heard()).toHaveLength(1))
    expect(samples()).toEqual([{ language: 'zh', text: '译文会用这个声音读出来。' }])
    expect(fakeAudio.heard()[0]).toMatchObject({ sinkId: 'headset', gain: 0.4 })

    await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(fakeAudio.heard()).toEqual([])
    expect(await listen('Chinese')).toBeEnabled()
  })

  it('stops when a session begins to listen', async () => {
    open()
    await userEvent.click(await listen('English'))
    await waitFor(() => expect(fakeAudio.heard()).toHaveLength(1))
    await session('starting')
    expect(fakeAudio.heard()).toEqual([])
  })

  it('says why it is refused, and when it cannot be made', async () => {
    const busy = new IpcError(interpretationErrorCodes.busy, 'busy')
    captionIpc.answer('ai.interpretation.spoken.sample', () => Promise.reject(busy))
    open()
    await userEvent.click(await listen('Chinese'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Pause or stop it first')

    captionIpc.answer('ai.interpretation.spoken.sample', () => ({
      problem: { reason: 'voice-failed', language: 'zh' }
    }))
    await userEvent.click(await listen('Chinese'))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The sample could not be played.'))
    expect(fakeAudio.contexts).toEqual([])
  })
})

describe('the output', () => {
  it('follows the system by name, and says when the chosen device is gone', async () => {
    open({ [ENABLED]: true })
    expect(await screen.findByRole('radio', { name: 'Follow system (Speakers)' })).toBeChecked()
    await userEvent.click(screen.getByRole('radio', { name: 'Headset' }))
    await waitFor(() => expect(read(DEVICE)).toBe('headset'))

    await act(async () => fakeAudio.changeDevices(fakeAudio.devices.slice(0, 2)))
    expect(await screen.findByRole('radio', { name: 'The chosen output is not connected' })).toBeChecked()
    expect(screen.getByRole('alert')).toHaveTextContent('so nothing is read aloud')
    expect(await toggle('These are headphones')).toBeDisabled()
  })

  it('leaves headphone marks intact if the newly selected output cannot be resolved', async () => {
    open({ [DEVICE]: 'speakers', [HEADPHONES]: ['headset', 'portable'] })
    const mark = await toggle('These are headphones')
    await waitFor(() => expect(mark).toBeEnabled())
    expect(mark).not.toBeChecked()

    const refresh = Promise.withResolvers<MediaDeviceInfo[]>()
    const enumerate = vi.spyOn(navigator.mediaDevices, 'enumerateDevices').mockReturnValue(refresh.promise)
    await userEvent.click(screen.getByRole('radio', { name: 'Headset' }))
    await waitFor(() => expect(read(DEVICE)).toBe('headset'))
    await act(async () => refresh.reject(new DOMException('Could not list outputs', 'NotAllowedError')))

    await userEvent.click(mark)
    expect(read(HEADPHONES)).toEqual(['headset', 'portable'])
    expect(mark).toBeDisabled()
    expect(await listen('Chinese')).toBeDisabled()
    expect(screen.getByRole('radio', { name: 'Headset' })).toBeChecked()

    enumerate.mockRestore()
    await act(async () => fakeAudio.changeDevices(fakeAudio.devices))
    await waitFor(() => expect(mark).toBeEnabled())
    expect(mark).toBeChecked()
    await userEvent.click(mark)
    await waitFor(() => expect(read(HEADPHONES)).toEqual(['portable']))
  })

  it('waits for a fresh system default before allowing a headphone mark', async () => {
    open({ [HEADPHONES]: ['speakers', 'portable'] })
    expect(await screen.findByRole('radio', { name: 'Follow system (Speakers)' })).toBeChecked()
    const mark = await toggle('These are headphones')
    expect(mark).toBeChecked()

    const previousDevices = await navigator.mediaDevices.enumerateDevices()
    const firstRefresh = Promise.withResolvers<MediaDeviceInfo[]>()
    const enumerate = vi.spyOn(navigator.mediaDevices, 'enumerateDevices').mockReturnValue(firstRefresh.promise)
    await act(async () => {
      fakeAudio.changeDevices(fakeAudio.devices)
      mark.click()
    })
    expect(read(HEADPHONES)).toEqual(['speakers', 'portable'])
    expect(mark).toBeDisabled()

    const withDefaultHeadset = fakeAudio.devices.map((device) =>
      device.deviceId === 'default' ? { ...device, groupId: 'usb', label: 'Default - Headset' } : device
    )
    enumerate.mockRejectedValue(new DOMException('Could not list outputs', 'NotAllowedError'))
    await act(async () => fakeAudio.changeDevices(withDefaultHeadset))
    await act(async () => firstRefresh.resolve(previousDevices))
    await userEvent.click(mark)
    expect(read(HEADPHONES)).toEqual(['speakers', 'portable'])
    expect(mark).toBeDisabled()

    enumerate.mockRestore()
    await act(async () => fakeAudio.changeDevices(withDefaultHeadset))
    expect(await screen.findByRole('radio', { name: 'Follow system (Headset)' })).toBeChecked()
    expect(mark).toBeEnabled()
    expect(mark).not.toBeChecked()
    await userEvent.click(mark)
    await waitFor(() => expect(read(HEADPHONES)).toEqual(['speakers', 'portable', 'headset']))
  })

  it('marks no device that the system does not name', async () => {
    fakeAudio.devices = [{ deviceId: 'default', groupId: '', label: '' }]
    open()
    expect(await screen.findByText('To mark your headphones, choose them in the list.')).toBeVisible()
    expect(await toggle('These are headphones')).toBeDisabled()
  })
})

it('saves speed, volume and catching up, with a way back to the default', async () => {
  open()
  const slider = (name: string) => screen.findByRole('slider', { name })
  ;(await slider('Speech speed')).focus()
  await userEvent.keyboard('{ArrowRight}')
  await waitFor(() => expect(read('feature.interpretation.spoken.speed')).toBe(1.05))
  ;(await slider('Volume')).focus()
  await userEvent.keyboard('{ArrowLeft}')
  await waitFor(() => expect(read('feature.interpretation.spoken.volume')).toBe(79))
  await userEvent.click(screen.getByRole('button', { name: 'Reset to default: Speech speed' }))
  await waitFor(() => expect(read('feature.interpretation.spoken.speed')).toBe(1))
  await userEvent.click(screen.getByRole('button', { name: 'Reset to default: Volume' }))
  await waitFor(() => expect(read('feature.interpretation.spoken.volume')).toBe(80))
  await userEvent.click(await toggle('Speed up'))
  await waitFor(() => expect(read('feature.interpretation.spoken.catch_up')).toBe(false))
})
