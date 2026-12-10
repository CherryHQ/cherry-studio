import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as IpcModule from '@renderer/ipc'
import { realtimeVoiceStore } from '@renderer/services/voice'
import { createUniqueModelId, MODEL_CAPABILITY } from '@shared/data/types/model'

import { ComposerRealtimeButton } from '../ComposerRealtimeButton'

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
  realtimeVoiceStore.resetForTest()
  fixtures.request.mockClear()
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

  it('opens the selected model in realtimeVoiceStore for the active agent session with saved voice settings', async () => {
    const user = userEvent.setup()
    render(<ComposerRealtimeButton topicId={topicId} />)
    await user.click(screen.getByRole('button', { name: 'Start realtime conversation' }))
    expect(realtimeVoiceStore.getSnapshot()).toMatchObject({
      topicId,
      modelName: 'GPT Realtime',
      providerName: 'OpenAI'
    })
    await waitFor(() =>
      expect(fixtures.request).toHaveBeenCalledWith(
        'ai.voice.realtime.start',
        expect.objectContaining({
          topicId,
          modelId: realtimeModel.id,
          voice: 'alloy'
        })
      )
    )
  })
})
