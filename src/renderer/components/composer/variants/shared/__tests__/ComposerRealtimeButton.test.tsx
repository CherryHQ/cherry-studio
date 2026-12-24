import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@renderer/data/PreferenceService'
import type * as IpcModule from '@renderer/ipc'
import { realtimeVoiceService } from '@renderer/services/voice'
import { createUniqueModelId, MODEL_CAPABILITY } from '@shared/data/types/model'

import { ComposerRealtimeButton, ComposerRealtimeEndButton } from '../ComposerRealtimeButton'

vi.unmock('@cherrystudio/ui')

const fixtures = vi.hoisted(() => ({
  models: [] as Array<{ id: string; providerId: string; name: string; isEnabled: boolean; capabilities: string[] }>,
  providers: [] as Array<{ id: string; name: string; type?: string; isEnabled: boolean }>,
  request: vi.fn(async (route: string) => {
    if (route === 'ai.voice.microphone.status') return 'granted'
    if (route === 'ai.voice.realtime.start') return new Promise(() => {})
    return undefined
  })
}))

vi.mock('@renderer/hooks/useModel', () => ({ useModels: () => ({ models: fixtures.models }) }))
vi.mock('@renderer/hooks/useProvider', () => ({ useProviders: () => ({ providers: fixtures.providers }) }))
vi.mock(
  '@renderer/data/hooks/usePreference',
  async () => (await import('@test-mocks/renderer/usePreference')).MockUsePreference
)
vi.mock('@renderer/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof IpcModule>()),
  ipcApi: { request: fixtures.request, on: vi.fn(() => vi.fn()) }
}))

const topicId = 'agent-session:sess-1'
const realtimeModel = {
  id: createUniqueModelId('openai', 'gpt-realtime'),
  providerId: 'openai',
  name: 'GPT Realtime',
  isEnabled: true,
  capabilities: [MODEL_CAPABILITY.REALTIME]
}
const fallback = {
  ...realtimeModel,
  id: createUniqueModelId('gemini', 'gemini-live'),
  providerId: 'gemini',
  name: 'Gemini Live'
}

beforeAll(async () => {
  await i18n.changeLanguage('en-US')
})

beforeEach(() => {
  realtimeVoiceService.resetForTest()
  fixtures.request.mockClear()
  vi.spyOn(preferenceService, 'getMultiple').mockImplementation(
    async (mapping) =>
      Object.fromEntries(
        Object.entries(mapping).map(([prop, key]) => [prop, MockUsePreferenceUtils.getPreferenceValue(key as never)])
      ) as never
  )
  fixtures.providers = [
    { id: 'openai', name: 'OpenAI', isEnabled: true },
    { id: 'gemini', name: 'Google', isEnabled: true }
  ]
  fixtures.models = [fallback, realtimeModel]
  MockUsePreferenceUtils.resetMocks()
  MockUsePreferenceUtils.setMultiplePreferenceValues({
    'feature.voice.realtime.model_id': realtimeModel.id,
    'feature.voice.realtime.voice_id': 'alloy',
    'feature.voice.realtime.output_device_id': 'headphones',
    'feature.voice.realtime.language': '',
    'feature.voice.realtime.vad_eagerness': 'high',
    'feature.voice.realtime.noise_reduction': 'far_field',
    'feature.voice.input.device_id': 'desktop-mic'
  })
})

describe('ComposerRealtimeButton', () => {
  it('stays hidden when no realtime model is selected, its provider is disabled, or the provider is unsupported', () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.voice.realtime.model_id', '')
    const { rerender } = render(<ComposerRealtimeButton topicId={topicId} />)
    expect(screen.queryByRole('button', { name: 'Start realtime conversation' })).not.toBeInTheDocument()

    MockUsePreferenceUtils.setPreferenceValue('feature.voice.realtime.model_id', realtimeModel.id)
    fixtures.providers[0].isEnabled = false
    rerender(<ComposerRealtimeButton topicId={topicId} />)
    expect(screen.queryByRole('button', { name: 'Start realtime conversation' })).not.toBeInTheDocument()

    const relayId = createUniqueModelId('openrouter', 'gpt-realtime')
    fixtures.providers.push({ id: 'openrouter', name: 'OpenRouter', type: 'openai', isEnabled: true })
    fixtures.models.push({ ...realtimeModel, id: relayId, providerId: 'openrouter' })
    MockUsePreferenceUtils.setPreferenceValue('feature.voice.realtime.model_id', relayId)
    rerender(<ComposerRealtimeButton topicId={topicId} />)
    expect(screen.queryByRole('button', { name: 'Start realtime conversation' })).not.toBeInTheDocument()
  })

  it('does not silently replace a retired Gemini Live model with an enabled alternative', () => {
    const id = createUniqueModelId('gemini', 'gemini-live-2.5-flash-preview')
    fixtures.models.push({ ...fallback, id })
    MockUsePreferenceUtils.setPreferenceValue('feature.voice.realtime.model_id', id)
    render(<ComposerRealtimeButton topicId={topicId} />)
    expect(screen.queryByRole('button', { name: 'Start realtime conversation' })).not.toBeInTheDocument()
  })

  it.each([
    ['', 'en-US'],
    ['auto', undefined],
    ['ja', 'ja']
  ] as const)('starts the selected call with saved audio settings and language "%s"', async (language, expected) => {
    MockUsePreferenceUtils.setPreferenceValue('feature.voice.realtime.language', language)
    const user = userEvent.setup()
    render(<ComposerRealtimeButton topicId={topicId} />)
    await user.click(screen.getByRole('button', { name: 'Start realtime conversation' }))
    expect(realtimeVoiceService.getSnapshot()).toMatchObject({
      topicId,
      modelName: 'GPT Realtime'
    })
    expect(realtimeVoiceService.getSnapshot()?.options).toEqual({
      topicId,
      modelId: realtimeModel.id,
      voice: 'alloy',
      outputDeviceId: 'headphones',
      microphoneDeviceId: 'desktop-mic'
    })
    await waitFor(() =>
      expect(fixtures.request).toHaveBeenCalledWith(
        'ai.voice.realtime.start',
        expect.objectContaining({
          topicId,
          modelId: realtimeModel.id,
          voice: 'alloy',
          language: expected,
          vadEagerness: 'high',
          noiseReduction: 'far_field'
        })
      )
    )
  })

  it('switches to inline speaker/mic mute controls while active and ends the call via the close button', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <>
        <ComposerRealtimeButton topicId={topicId} />
        <ComposerRealtimeEndButton topicId={topicId} />
      </>
    )
    await user.click(screen.getByRole('button', { name: 'Start realtime conversation' }))
    expect(screen.queryByRole('button', { name: 'Start realtime conversation' })).not.toBeInTheDocument()

    const muteOutput = await screen.findByRole('button', { name: 'Mute audio output' })
    const muteMic = screen.getByRole('button', { name: 'Mute microphone' })
    expect(muteOutput).toBeEnabled()
    expect(muteMic).toBeEnabled()

    await user.click(muteOutput)
    expect(screen.getByRole('button', { name: 'Unmute audio output' })).toBeInTheDocument()

    await user.click(muteMic)
    expect(screen.getByRole('button', { name: 'Unmute microphone' })).toBeInTheDocument()

    rerender(<ComposerRealtimeButton topicId={topicId} showInlineEndButton />)
    await user.click(screen.getByRole('button', { name: 'End conversation' }))
    await waitFor(() => expect(realtimeVoiceService.getSnapshot()).toBeUndefined())
  })
})
