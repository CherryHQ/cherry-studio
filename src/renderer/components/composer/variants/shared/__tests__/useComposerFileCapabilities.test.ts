import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import de from '@renderer/i18n/locales/de-de.json'
import en from '@renderer/i18n/locales/en-us.json'
import fr from '@renderer/i18n/locales/fr-fr.json'
import { anyFileExt } from '@renderer/utils/file'
import { type Model, ENDPOINT_TYPE, MODEL_CAPABILITY, type ModelCapability } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { audioExts, documentExts, heifImageExts, imageExts, textExts, videoExts } from '@shared/utils/file'

import { useComposerFileCapabilities } from '../useComposerFileCapabilities'

const { providers } = vi.hoisted(() => ({ providers: [] as Provider[] }))
vi.mock('@renderer/hooks/useProvider', () => ({ useProviders: () => ({ providers }) }))

const model = (id: string, capabilities: ModelCapability[] = []) => ({ id, capabilities }) as unknown as Model
const containsAll = (haystack: string[], needles: readonly string[]) => needles.every((n) => haystack.includes(n))
const ALL_EXTS = [...imageExts, ...audioExts, ...videoExts, ...documentExts, ...textExts]

describe('useComposerFileCapabilities', () => {
  describe('agent surface (bare model)', () => {
    it('disables attachments when no model is active', () => {
      const { result } = renderHook(() => useComposerFileCapabilities(undefined))

      expect(result.current.canAddImageFile).toBe(false)
      expect(result.current.canAddTextFile).toBe(false)
      expect(result.current.supportedExts).toEqual([])
    })

    it('allows every file type on any model — agent reads attachments by path, not by modality', () => {
      // No audio/video capability, yet every type is allowed: the agent forwards file paths
      // and reads them with its own tools, so the model's modality is irrelevant.
      const { result } = renderHook(() => useComposerFileCapabilities(model('m1')))

      expect(result.current.canAddImageFile).toBe(true)
      expect(result.current.canAddTextFile).toBe(true)
      expect(containsAll(result.current.supportedExts, ALL_EXTS)).toBe(true)
      // "Every file type" is the wildcard, not the modality catalogs: a format none
      // of them lists (`.onnx`, `.dwg`, `.h5`) must attach on the agent surface too.
      expect(result.current.supportedExts).toContain(anyFileExt)
    })
  })

  describe('chat surface (mentioned models + fallback)', () => {
    it('allows code / script / configuration text files on any model', () => {
      const { result } = renderHook(() => useComposerFileCapabilities({ models: [], fallbackModel: model('m1') }))

      expect(containsAll(result.current.supportedExts, ['.cs', '.css', '.sh', '.bash'])).toBe(true)
      expect(containsAll(result.current.supportedExts, ['.conf', '.config', '.yaml', '.toml', '.ini'])).toBe(true)
    })

    it('gates audio/video on the model capability (no fallback for them)', () => {
      const { result } = renderHook(() => useComposerFileCapabilities({ models: [], fallbackModel: model('m1') }))

      expect(containsAll(result.current.supportedExts, audioExts)).toBe(false)
      expect(containsAll(result.current.supportedExts, videoExts)).toBe(false)
    })

    it('adds audio exts only when every mentioned model supports audio input', () => {
      const audio = MODEL_CAPABILITY.AUDIO_RECOGNITION
      const models = [model('a', [audio]), model('b', [audio])]

      const { result } = renderHook(() => useComposerFileCapabilities({ models, fallbackModel: undefined }))

      expect(containsAll(result.current.supportedExts, audioExts)).toBe(true)
      expect(containsAll(result.current.supportedExts, videoExts)).toBe(false)

      const mixed = [model('a', [audio]), model('b')]
      const { result: mixedResult } = renderHook(() =>
        useComposerFileCapabilities({ models: mixed, fallbackModel: undefined })
      )

      expect(containsAll(mixedResult.current.supportedExts, audioExts)).toBe(false)
    })

    it('falls back to the assistant model for audio when nothing is mentioned', () => {
      const fallbackModel = model('assistant', [MODEL_CAPABILITY.AUDIO_RECOGNITION])

      const { result } = renderHook(() => useComposerFileCapabilities({ models: [], fallbackModel }))

      expect(containsAll(result.current.supportedExts, audioExts)).toBe(true)
    })

    it('gates HEIF/HEIC extensions on vision capability while keeping other image formats', () => {
      const nonHeifImages = imageExts.filter((ext) => !heifImageExts.includes(ext))
      const textOnly = model('text')
      const vision = model('vision', [MODEL_CAPABILITY.IMAGE_RECOGNITION])

      const { result: textResult } = renderHook(() =>
        useComposerFileCapabilities({ models: [], fallbackModel: textOnly })
      )
      expect(containsAll(textResult.current.supportedExts, nonHeifImages)).toBe(true)
      expect(textResult.current.supportedExts).not.toContain('.heic')
      expect(textResult.current.supportedExts).not.toContain('.heif')
      expect(textResult.current.acceptsFile({ ext: '.HEIC', size: 1024 })).toBe(false)
      expect(textResult.current.acceptsFile({ ext: '.heif', size: 1024 })).toBe(false)
      expect(textResult.current.acceptsFile({ ext: '.png', size: 1024 })).toBe(true)

      const { result: visionResult } = renderHook(() =>
        useComposerFileCapabilities({ models: [], fallbackModel: vision })
      )
      expect(containsAll(visionResult.current.supportedExts, heifImageExts)).toBe(true)
      expect(visionResult.current.acceptsFile({ ext: '.HEIC', size: 1024 })).toBe(true)
      expect(visionResult.current.acceptsFile({ ext: '.heif', size: 1024 })).toBe(true)

      const { result: mixedResult } = renderHook(() =>
        useComposerFileCapabilities({ models: [vision, textOnly], fallbackModel: undefined })
      )
      expect(mixedResult.current.supportedExts).not.toContain('.heic')
      expect(mixedResult.current.acceptsFile({ ext: '.heic', size: 1024 })).toBe(false)

      const { result: agentResult } = renderHook(() => useComposerFileCapabilities(textOnly))
      expect(containsAll(agentResult.current.supportedExts, heifImageExts)).toBe(true)
      expect(agentResult.current.acceptsFile({ ext: '.heic', size: 1024 })).toBe(true)
    })
  })
})

it.each(['openai', 'azure', 'dmxapi'])(
  'limits %s Chat Completions audio for single and mixed selections',
  (adapterFamily) => {
    const endpoint = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    providers.push({
      id: 'audio',
      defaultChatEndpoint: endpoint,
      endpointConfigs: { [endpoint]: { adapterFamily } }
    } as Provider)
    const chat = {
      ...model('chat', [MODEL_CAPABILITY.AUDIO_RECOGNITION]),
      providerId: 'audio',
      apiModelId: 'gpt-audio'
    }
    const other = model('other', [MODEL_CAPABILITY.AUDIO_RECOGNITION])
    try {
      for (const models of [[], [other, chat]]) {
        const { result } = renderHook(() => useComposerFileCapabilities({ models, fallbackModel: chat }))
        expect(result.current.supportedExts.filter((ext) => audioExts.includes(ext))).toEqual(['.mp3', '.wav'])
        expect(result.current.acceptsFile({ ext: '.OGG', size: 1024 })).toBe(false)
        expect(result.current.acceptsFile({ ext: '.WAV', size: 1024 })).toBe(true)
      }
    } finally {
      providers.length = 0
    }
  }
)

describe('Astra audio attachments', () => {
  const maxBytes = 39_321_576
  const astra = {
    ...model('astra', [MODEL_CAPABILITY.AUDIO_RECOGNITION]),
    apiModelId: 'gpt-6.3-astra',
    endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
  }

  it.each(['.mp3', '.wav', '.ogg'])('enforces the raw size limit for %s files', (ext) => {
    const { result } = renderHook(() => useComposerFileCapabilities({ models: [astra], fallbackModel: undefined }))
    expect(result.current.supportedExts).toContain(ext)
    expect(result.current.acceptsFile({ ext, size: 1024 })).toBe(true)
    expect(result.current.acceptsFile({ ext, size: maxBytes })).toBe(true)
    expect(result.current.acceptsFile({ ext, size: 39_321_577 })).toBe(false)
    expect(result.current.acceptsFile({ ext, size: 39_321_600 })).toBe(false)
  })

  it.each([
    ['en-US', en],
    ['de-DE', de],
    ['fr-FR', fr]
  ] as const)('advertises the exact raw byte maximum using %s grouping', (locale, messages) => {
    expect(messages['chat.input.unsupported_audio_file']).toContain(maxBytes.toLocaleString(locale))
  })

  it('restricts chat audio regardless of extension case without restricting agent files', () => {
    const { result } = renderHook(() => useComposerFileCapabilities({ models: [astra], fallbackModel: undefined }))
    expect(result.current.supportedExts).not.toContain('.aac')
    expect(result.current.supportedExts).not.toContain('.flac')
    expect(result.current.acceptsFile({ ext: '.aac', size: 1024 })).toBe(false)
    expect(result.current.acceptsFile({ ext: '.flac', size: 1024 })).toBe(false)
    expect(result.current.acceptsFile({ ext: '.WAV', size: maxBytes })).toBe(true)
    expect(result.current.acceptsFile({ ext: '.wav', size: 40 * 1024 * 1024 })).toBe(false)
    const { result: agent } = renderHook(() => useComposerFileCapabilities(astra))
    expect(agent.current.acceptsFile({ ext: '.flac', size: 40 * 1024 * 1024 })).toBe(true)
  })
})

it.each(['openai', 'aihubmix'])('validates synced %s Astra media without endpoint metadata', (providerId) => {
  providers.splice(0, providers.length, {
    id: providerId,
    presetProviderId: providerId,
    defaultChatEndpoint:
      providerId === 'aihubmix' ? ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS : ENDPOINT_TYPE.OPENAI_RESPONSES,
    endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://example.test' } }
  } as Provider)
  const astra = {
    ...model('synced-astra', [MODEL_CAPABILITY.AUDIO_RECOGNITION, MODEL_CAPABILITY.VIDEO_RECOGNITION]),
    providerId,
    apiModelId: 'gpt-6.3-astra'
  }
  const { result } = renderHook(() => useComposerFileCapabilities({ models: [], fallbackModel: astra }))
  expect(result.current.acceptsFile({ ext: '.flac', size: 1024 })).toBe(false)
  expect(result.current.acceptsFile({ ext: '.aac', size: 1024 })).toBe(false)
  expect(result.current.acceptsFile({ ext: '.wav', size: 40 * 1024 * 1024 })).toBe(false)
  expect(result.current.acceptsFile({ ext: '.wav', size: 1024 })).toBe(true)
  const videoSupported = providerId === 'openai'
  expect(result.current.supportedExts.includes('.mp4')).toBe(videoSupported)
  expect(result.current.acceptsFile({ ext: '.MP4', size: 1024 })).toBe(videoSupported)
  providers.length = 0
})
