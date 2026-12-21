import { useNavigate } from '@tanstack/react-router'
import { Download, Mic, Play, Square } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  HelpTooltip,
  InputNumber,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  Switch
} from '@cherrystudio/ui'
import { clampSpeechSpeed, speechSpeedRange } from '@cherrystudio/voice-runtime/catalog'
import type { VoiceVendorId } from '@cherrystudio/voice-runtime/contracts'
import { useSharedCacheSelector } from '@data/hooks/useCache'
import { useMultiplePreferences, usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { RealtimeVoicePreferences } from '@renderer/components/voice/RealtimeVoicePreferences'
import { useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { useTheme } from '@renderer/hooks/useTheme'
import { appLanguageOptions, isAppLanguage } from '@renderer/i18n/languages'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsFlatGroupClassName
} from '@renderer/pages/settings/settingsStyles'
import { popup } from '@renderer/services/popup'
import {
  enumerateAudioDeviceGroups,
  subscribeMicrophoneChanges,
  type MicrophoneDevice,
  getDefaultVoiceLanguage,
  speechPlaybackService,
  type SpeechPlaybackSnapshot,
  VoiceDomainError,
  voiceService
} from '@renderer/services/voice'
import { cn } from '@renderer/utils/style'
import { isVoiceRecognitionOff, VOICE_RECOGNITION_OFF } from '@renderer/utils/voiceRecognitionPreference'
import {
  APPLE_ASR_MODEL_ID,
  APPLE_TTS_MODEL_ID,
  FUNASR_MODEL_ID,
  QWEN3_ASR_MODEL_ID,
  DOWNLOADABLE_TRANSCRIPTION_BUNDLES,
  QWEN3_TTS_MODEL_ID,
  KOKORO_TTS_MODEL_ID,
  DOWNLOADABLE_SPEECH_BUNDLES,
  WINDOWS_ASR_MODEL_ID,
  WINDOWS_TTS_MODEL_ID,
  type LocalSpeechModelId,
  type LocalVoiceModelDescriptor,
  isTranscriptionModelId,
  isSpeechModelId,
  TranscriptionLanguageSource,
  VoiceResourceOperation,
  type LocalVoiceModelId,
  type LocalTranscriptionModelId
} from '@shared/ai/localVoice'
import {
  isCloudVoiceModelId,
  resolveCloudVoiceVendor,
  supportsCloudRealtime,
  supportsCloudSpeech,
  supportsCloudTranscription
} from '@shared/ai/voice'
import { LOCAL_MODEL_STATUS_CACHE_KEY } from '@shared/data/presets/localModel'
import { type Model, parseUniqueModelId } from '@shared/data/types/model'
import type { VoiceErrorReason } from '@shared/ipc/errors/voice'
import { defaultLanguage as fallbackSampleCatalog } from '@shared/utils/languages'

import { DictationShortcutSettings } from './DictationShortcutSettings'

type ModelStatus = 'unsupported' | 'not_installed' | 'installing' | 'ready' | 'failed' | 'loading'

interface StatusState {
  status: ModelStatus
  reason?: VoiceErrorReason
  percent?: number
}

interface QueriedRecognitionStatus {
  modelId: Model['id']
  language: string
  result: StatusState
}

interface QueriedSpeechStatus {
  modelId: Model['id']
  language?: string
  voice?: string
  result: StatusState
}

interface VoiceSelectOption {
  value: string
  label: string
  disabled?: boolean
}

type ListedVoice = Awaited<ReturnType<typeof voiceService.listVoices>>[number]

const logger = loggerService.withContext('VoiceSettings')

const EMPTY_VALUE = '__automatic__'
const INSTALL_LOCALE_PREFIX = '__install__:'
const SYSTEM_SETTINGS_VALUE = '__system_settings__'
const DOWNLOAD_MODEL_PREFIX = '__download_model__:'
const RECOGNITION_PREFERENCE_KEYS = {
  modelId: 'feature.voice.recognition.model_id',
  language: 'feature.voice.recognition.language'
} as const
const SPEECH_PREFERENCE_KEYS = {
  modelId: 'feature.voice.speech.model_id',
  voiceId: 'feature.voice.speech.voice_id',
  language: 'feature.voice.speech.language'
} as const
const REALTIME_MODEL_PREFERENCE_KEYS = {
  modelId: 'feature.voice.realtime.model_id',
  voiceId: 'feature.voice.realtime.voice_id'
} as const
const MODEL_LABEL_KEYS: Record<LocalVoiceModelId, string> = {
  [APPLE_ASR_MODEL_ID]: 'settings.voice.model.apple_asr',
  [APPLE_TTS_MODEL_ID]: 'settings.voice.model.apple_tts',
  [QWEN3_TTS_MODEL_ID]: 'settings.voice.model.qwen3_tts',
  [KOKORO_TTS_MODEL_ID]: 'settings.voice.model.kokoro_tts',
  [FUNASR_MODEL_ID]: 'settings.voice.model.funasr',
  [QWEN3_ASR_MODEL_ID]: 'settings.voice.model.qwen3_asr',
  [WINDOWS_ASR_MODEL_ID]: 'settings.voice.model.windows_asr',
  [WINDOWS_TTS_MODEL_ID]: 'settings.voice.model.windows_tts'
}

function statusKey(status: StatusState): string {
  if (status.status === 'loading') return 'common.loading'
  if (status.status === 'installing') return 'settings.voice.status.installing'
  if (
    status.reason &&
    ['asset_required', 'download_failed', 'model_load_failed', 'voice_unavailable', 'worker_crashed'].includes(
      status.reason
    )
  )
    return `settings.voice.status.${status.reason}`
  return `settings.voice.status.${status.status}`
}

function recognitionStatusKey(status: StatusState): string {
  if (status.status !== 'loading' && status.status !== 'installing' && status.reason === 'model_required') {
    return 'settings.voice.status.model_required'
  }
  return statusKey(status)
}

function cloudStatusKey(status: StatusState): string {
  switch (status.reason) {
    case 'unauthorized':
    case 'invalid_request':
      return 'settings.voice.status.check_provider'
    case 'unsupported':
    case 'model_required':
      return 'settings.voice.status.cloud_model_unavailable'
    default:
      return statusKey(status)
  }
}

function normalizeLocaleTag(locale: string): string {
  return locale.trim().replaceAll('_', '-').toLowerCase()
}

function localesCompatible(voiceLocale: string, targetLocale: string): boolean {
  const candidate = normalizeLocaleTag(voiceLocale)
  const target = normalizeLocaleTag(targetLocale)
  if (!candidate || !target) return true
  if (candidate === target) return true
  const [candidateLang] = candidate.split('-')
  const [targetLang] = target.split('-')
  return candidateLang === targetLang && (!candidate.includes('-') || !target.includes('-'))
}

function voiceMatchesLanguage(voice: ListedVoice, language: string): boolean {
  if (voice.language === '') return true
  const tags = voice.languages?.length ? voice.languages : [voice.language]
  return tags.some((tag) => localesCompatible(tag, language))
}

function errorKey(error: boolean | string): string {
  if (error === 'busy') return 'settings.voice.playback.error.busy'
  if (
    typeof error === 'string' &&
    [
      'download_failed',
      'model_load_failed',
      'no_speech',
      'worker_crashed',
      'timeout',
      'microphone_permission',
      'microphone_unavailable',
      'microphone_unreadable',
      'recording_failed'
    ].includes(error)
  )
    return `settings.voice.status.${error}`
  return 'settings.voice.status.operation_failed'
}

function optionalValue(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim() ?? ''
  return trimmed || undefined
}

function languageValue(value: string | null | undefined): string | undefined {
  const language = optionalValue(value)
  return language?.toLowerCase() === 'auto' ? undefined : language
}

function languageLabel(language: string, displayNames: Intl.DisplayNames, worldLabel: string): string {
  try {
    const label = displayNames.of(language) ?? language
    // Electron may leave the world-region code untranslated.
    return new Intl.Locale(language).region === '001' ? label.replace('001', worldLabel) : label
  } catch {
    return language
  }
}

function previewSampleCatalog(locale: string): string {
  if (isAppLanguage(locale)) return locale
  let language: string
  try {
    language = new Intl.Locale(locale).language
  } catch {
    return fallbackSampleCatalog
  }
  const catalogs = appLanguageOptions.filter((option) => new Intl.Locale(option.value).language === language)
  // zh-CN and zh-TW are distinct catalogs; only an unambiguous language may borrow one.
  return catalogs.length === 1 ? catalogs[0].value : fallbackSampleCatalog
}

function trackSettingsInspection(pending: Set<Promise<unknown>>, promise: Promise<unknown>) {
  pending.add(promise)
  void promise.finally(() => pending.delete(promise)).catch(() => undefined)
}

async function settleSettingsInspections(pending: Set<Promise<unknown>>) {
  while (pending.size > 0) await Promise.allSettled(Array.from(pending))
}

function VoiceSettings() {
  const { t, i18n } = useTranslation()
  const { theme } = useTheme()
  const navigate = useNavigate()
  const [recognitionPreferences, setRecognitionPreferences] = useMultiplePreferences(RECOGNITION_PREFERENCE_KEYS)
  const { language: recognitionLanguage, modelId: recognitionModel } = recognitionPreferences
  const [speechPreferences, setSpeechPreferences] = useMultiplePreferences(SPEECH_PREFERENCE_KEYS)
  const { modelId: speechModel, voiceId: speechVoice, language: speechLanguage } = speechPreferences
  const [{ modelId: realtimeModel, voiceId: realtimeVoice }, setRealtimeModelPreferences] =
    useMultiplePreferences(REALTIME_MODEL_PREFERENCE_KEYS)
  const [outputDeviceId, setOutputDeviceId] = usePreference('feature.voice.realtime.output_device_id')
  const [savedSpeed, setSpeechSpeed] = usePreference('feature.voice.speech.speed')
  const [microphoneDeviceId, setMicrophoneDeviceId] = usePreference('feature.voice.input.device_id')
  const [microphones, setMicrophones] = useState<readonly MicrophoneDevice[]>([])
  const [audioOutputs, setAudioOutputs] = useState<readonly MicrophoneDevice[]>([])
  const [microphonesFailed, setMicrophonesFailed] = useState(false)
  const [testingMicrophone, setTestingMicrophone] = useState(false)
  const [microphoneReady, setMicrophoneReady] = useState(false)
  const [microphoneLevel, setMicrophoneLevel] = useState(0)
  const [microphoneError, setMicrophoneError] = useState<VoiceErrorReason>()
  const microphoneQueryGeneration = useRef(0)
  const microphoneAuthorization = useRef<AbortController | null>(null)
  const [autoRead, setAutoRead] = usePreference('feature.voice.auto_read.enabled')
  const [disclosureConfirmed, setDisclosureConfirmed] = usePreference('feature.voice.auto_read.disclosure_confirmed')
  const speech = useSyncExternalStore(
    speechPlaybackService.subscribe,
    speechPlaybackService.getSnapshot,
    speechPlaybackService.getSnapshot
  )
  const [models, setModels] = useState<readonly LocalVoiceModelDescriptor[]>([])
  const { providers, isLoading: providersLoading } = useProviders({ enabled: true })
  const { models: providerModels, isLoading: providerModelsLoading } = useModels({ enabled: true })
  const { cloudTranscriptionModels, cloudSpeechModels, realtimeModels } = useMemo(() => {
    const enabledProviders = new Map(providers.filter((provider) => provider.isEnabled).map((p) => [p.id, p]))
    const cloudTranscriptionModels: { value: Model['id']; label: string }[] = []
    const cloudSpeechModels: { value: Model['id']; label: string; vendor: VoiceVendorId }[] = []
    const realtimeModels: { value: Model['id']; label: string; vendor: VoiceVendorId; apiModelId: string }[] = []
    for (const model of providerModels) {
      const provider = enabledProviders.get(model.providerId)
      if (!provider || !model.isEnabled || !isCloudVoiceModelId(model.id)) continue
      const option = { value: model.id, label: `${model.name} (${provider.name})` }
      const vendor = resolveCloudVoiceVendor(provider)
      if (supportsCloudRealtime(model, vendor)) {
        realtimeModels.push({
          ...option,
          vendor,
          apiModelId: model.apiModelId ?? parseUniqueModelId(model.id).modelId
        })
      }
      if (supportsCloudTranscription(model, vendor)) cloudTranscriptionModels.push(option)
      if (supportsCloudSpeech(model, vendor)) cloudSpeechModels.push({ ...option, vendor })
    }
    return { cloudTranscriptionModels, cloudSpeechModels, realtimeModels }
  }, [providerModels, providers])
  const cloudModelsLoading = providersLoading || providerModelsLoading
  const cloudRecognitionOption = cloudTranscriptionModels.find(({ value }) => value === recognitionModel)
  const cloudSpeechOption = cloudSpeechModels.find(({ value }) => value === speechModel)
  const speedRange = speechSpeedRange(cloudSpeechOption?.vendor)
  const speechSpeed = clampSpeechSpeed(savedSpeed, cloudSpeechOption?.vendor)
  const realtimeOption = realtimeModels.find(({ value }) => value === realtimeModel)
  const availableRealtimeModel = realtimeOption?.value
  const unavailableRealtimeModel = !!realtimeModel && !availableRealtimeModel && !cloudModelsLoading
  const [realtimeVoiceCatalog, setRealtimeVoiceCatalog] = useState<{
    modelId: Model['id']
    voices?: ListedVoice[]
    transientError?: boolean
  }>()
  const [realtimeVoiceRetryTick, setRealtimeVoiceRetryTick] = useState(0)
  const realtimeVoices =
    realtimeVoiceCatalog?.modelId === availableRealtimeModel ? realtimeVoiceCatalog?.voices : undefined
  const asrInstallationStatus = useSharedCacheSelector([LOCAL_MODEL_STATUS_CACHE_KEY], ([snapshots]) =>
    Object.values(DOWNLOADABLE_TRANSCRIPTION_BUNDLES)
      .map((id) => snapshots?.[id]?.status)
      .join(',')
  )
  const ttsInstallationStatus = useSharedCacheSelector([LOCAL_MODEL_STATUS_CACHE_KEY], ([snapshots]) =>
    Object.values(DOWNLOADABLE_SPEECH_BUNDLES)
      .map((id) => snapshots?.[id]?.status)
      .join(',')
  )
  const [downloadableModelStatuses, setDownloadableModelStatuses] = useState<
    Partial<Record<LocalVoiceModelId, StatusState>>
  >({})
  const [asrLocales, setAsrLocales] = useState<Awaited<ReturnType<typeof voiceService.listTranscriptionLocales>>>()
  const [defaultAsrModel, setDefaultAsrModel] = useState<LocalTranscriptionModelId>()
  const [defaultSpeechModel, setDefaultSpeechModel] = useState<LocalSpeechModelId>()
  const [defaultVoice, setDefaultVoice] =
    useState<Awaited<ReturnType<typeof voiceService.resolveSpeechConfiguration>>>()
  const [voices, setVoices] = useState<readonly ListedVoice[]>([])
  const [voicesLoading, setVoicesLoading] = useState(true)
  const [queriedRecognitionStatus, setQueriedRecognitionStatus] = useState<QueriedRecognitionStatus>()
  const [queriedSpeechStatus, setQueriedSpeechStatus] = useState<QueriedSpeechStatus>()
  const [microphoneStatus, setMicrophoneStatus] =
    useState<Awaited<ReturnType<typeof voiceService.getMicrophoneStatus>>>()
  const [installingLocale, setInstallingLocale] = useState(false)
  const localeSelectionPending = useRef(false)
  const localeSelectionGeneration = useRef(0)
  const recognitionInspectionRef = useRef<Promise<void>>(Promise.resolve())
  const installingRecognitionLocaleRef = useRef(false)
  const pendingSettingsInspectionsRef = useRef(new Set<Promise<unknown>>())
  const [actionFailed, setActionFailed] = useState<boolean | VoiceErrorReason>(false)
  const [previewFailure, setPreviewFailure] = useState<{ snapshot: SpeechPlaybackSnapshot; reason: VoiceErrorReason }>()
  const autoReadRef = useRef<HTMLButtonElement>(null)
  const previewController = useRef<AbortController | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const speechStatusCheckRef = useRef<Promise<void>>(Promise.resolve())
  const loadedCatalogs = useRef(new Set<string>())
  const catalogAttempt = useRef(-1)
  const [queryRevision, setQueryRevision] = useState(0)
  const [catalogLoading, setCatalogLoading] = useState(true)

  useEffect(() => {
    let current = true
    if (catalogAttempt.current === queryRevision) loadedCatalogs.current.clear()
    catalogAttempt.current = queryRevision
    setCatalogLoading(true)
    const load = async (key: string, query: () => Promise<void>) => {
      if (loadedCatalogs.current.has(key)) return
      try {
        await query()
      } catch (error) {
        logger.warn('Voice catalog query failed', { key, error })
        throw error
      }
      if (current) loadedCatalogs.current.add(key)
    }
    void voiceService
      .initialize()
      .then(async () => {
        await Promise.allSettled([
          load('models', async () => {
            const result = await voiceService.listModels()
            if (!current) return
            setModels(result.models)
            setDefaultAsrModel(result.defaultAsrModelId)
            setDefaultSpeechModel(result.defaultSpeechModelId)
          }),
          load('microphone', async () => {
            const result = await voiceService.getMicrophoneStatus()
            if (current) setMicrophoneStatus(result)
          })
        ])
      })
      .catch((error) => {
        logger.warn('Voice catalog query failed', { error })
      })
      .finally(() => {
        if (current) setCatalogLoading(false)
      })
    return () => {
      current = false
    }
  }, [queryRevision])

  useEffect(() => {
    if (installingRecognitionLocaleRef.current) return
    let current = true
    const downloadable = models.filter((model) => model.resourceOperations.includes(VoiceResourceOperation.Download))
    const inspection = Promise.all(
      downloadable.map((model) => {
        const status = voiceService.getModelStatus({ modelId: model.id })
        trackSettingsInspection(pendingSettingsInspectionsRef.current, status)
        return status.then((result) => [model.id, result] as const)
      })
    )
    void inspection
      .then((statuses) => {
        if (current) setDownloadableModelStatuses(Object.fromEntries(statuses))
      })
      .catch((error) => {
        logger.warn('Voice catalog query failed', { error })
      })
    return () => {
      current = false
    }
  }, [models, queryRevision, asrInstallationStatus, ttsInstallationStatus])

  const recognitionOff = isVoiceRecognitionOff(recognitionModel)
  const recognitionIsCloud = !!recognitionModel && isCloudVoiceModelId(recognitionModel)
  const configuredRecognitionModel =
    recognitionIsCloud || isTranscriptionModelId(recognitionModel) ? recognitionModel : undefined
  const hasConfiguredRecognitionModel = optionalValue(recognitionModel) !== undefined
  const effectiveRecognitionModel = recognitionOff
    ? undefined
    : hasConfiguredRecognitionModel
      ? configuredRecognitionModel
      : defaultAsrModel
  const recognitionDescriptor = models.find((model) => model.id === effectiveRecognitionModel)
  const automaticLanguage = recognitionIsCloud || recognitionDescriptor?.localeSelection === null
  const incompatibleLanguage = automaticLanguage && !recognitionIsCloud ? languageValue(recognitionLanguage) : undefined
  const defaultLanguage = getDefaultVoiceLanguage(i18n.resolvedLanguage ?? i18n.language)
  const effectiveRecognitionLanguage = languageValue(recognitionLanguage) ?? defaultLanguage
  const selectedVoice = voices.find((voice) => voice.id === speechVoice)
  const effectiveSpeechLanguage = languageValue(speechLanguage) ?? defaultLanguage
  const speechIsCloud = !!speechModel && isCloudVoiceModelId(speechModel)
  useLayoutEffect(() => {
    setPreviewLoading(false)
    return () => {
      previewController.current?.abort()
      previewController.current = null
    }
  }, [effectiveSpeechLanguage, speechModel, speechVoice, speechSpeed])

  const speechLanguageOptions = useMemo<VoiceSelectOption[]>(() => {
    const displayNames = new Intl.DisplayNames([i18n.language], { type: 'language', languageDisplay: 'standard' })
    const worldLabel = t('settings.voice.language.world')
    const languages = new Set(voices.flatMap((voice) => voice.languages ?? [voice.language]).filter(Boolean))
    if (effectiveSpeechLanguage) languages.add(effectiveSpeechLanguage)
    return [
      {
        value: EMPTY_VALUE,
        label: t('settings.voice.language.follow_interface', {
          language: languageLabel(defaultLanguage, displayNames, worldLabel)
        })
      },
      ...Array.from(languages)
        .map((language) => ({
          value: language,
          label: languageLabel(language, displayNames, worldLabel),
          disabled: !voices.some((voice) => voiceMatchesLanguage(voice, language))
        }))
        .sort((a, b) => a.label.localeCompare(b.label, i18n.language))
    ]
  }, [defaultLanguage, effectiveSpeechLanguage, i18n.language, t, voices])
  const speechVoiceOptions: VoiceSelectOption[] = [
    {
      value: EMPTY_VALUE,
      label: t('settings.voice.speech.language_default', {
        name:
          defaultVoice?.status.status === 'ready'
            ? (voices.find((voice) => voice.id === defaultVoice.voice)?.name ??
              t(voicesLoading ? 'common.loading' : 'settings.voice.status.voice_unavailable'))
            : t(
                defaultVoice
                  ? speechIsCloud
                    ? cloudStatusKey(defaultVoice.status)
                    : statusKey(defaultVoice.status)
                  : 'common.loading'
              )
      })
    },
    ...voices
      .filter((voice) => voiceMatchesLanguage(voice, effectiveSpeechLanguage))
      .map((voice) => ({ value: voice.id, label: voice.name }))
      .sort((a, b) => a.label.localeCompare(b.label, i18n.language))
  ]
  if (speechVoice && (!selectedVoice || !voiceMatchesLanguage(selectedVoice, effectiveSpeechLanguage))) {
    speechVoiceOptions.push({
      value: speechVoice,
      label: selectedVoice
        ? `${selectedVoice.name} · ${t('settings.voice.status.voice_unavailable')}`
        : t('settings.voice.status.voice_unavailable'),
      disabled: true
    })
  }
  const recognitionLanguageOptions = useMemo<VoiceSelectOption[]>(() => {
    const displayNames = new Intl.DisplayNames([i18n.language], { type: 'language', languageDisplay: 'standard' })
    const worldLabel = t('settings.voice.language.world')
    const label = (tag: string) => languageLabel(tag, displayNames, worldLabel)
    const options: VoiceSelectOption[] = asrLocales
      ? asrLocales.supported.map((tag) => ({ value: tag, label: label(tag) }))
      : []
    const configuredLanguage = languageValue(recognitionLanguage)
    if (!asrLocales) {
      if (configuredLanguage) {
        options.push({
          value: configuredLanguage,
          label: label(configuredLanguage),
          disabled: true
        })
      }
    } else if (!asrLocales.supported.includes(effectiveRecognitionLanguage)) {
      options.push({
        value: effectiveRecognitionLanguage,
        label: label(effectiveRecognitionLanguage),
        disabled: true
      })
    }
    return [
      {
        value: EMPTY_VALUE,
        label: t('settings.voice.language.follow_interface', { language: label(defaultLanguage) })
      },
      ...options.sort((a, b) => a.label.localeCompare(b.label, i18n.language))
    ]
  }, [asrLocales, defaultLanguage, effectiveRecognitionLanguage, i18n.language, recognitionLanguage, t])
  const recognitionStatus: StatusState =
    hasConfiguredRecognitionModel && !configuredRecognitionModel
      ? { status: 'unsupported', reason: 'unsupported' }
      : !effectiveRecognitionModel
        ? { status: catalogLoading ? 'loading' : 'unsupported' }
        : queriedRecognitionStatus?.modelId === effectiveRecognitionModel &&
            queriedRecognitionStatus.language === effectiveRecognitionLanguage
          ? queriedRecognitionStatus.result
          : { status: 'loading' }
  const configuredSpeechModel = speechModel
    ? speechIsCloud || isSpeechModelId(speechModel)
      ? speechModel
      : undefined
    : defaultSpeechModel
  const configuredSpeechLanguage = languageValue(speechLanguage)
  const configuredSpeechVoice = optionalValue(speechVoice)
  const speechStatus: StatusState =
    speechModel && !configuredSpeechModel
      ? { status: 'unsupported', reason: 'unsupported' }
      : configuredSpeechModel &&
          queriedSpeechStatus?.modelId === configuredSpeechModel &&
          queriedSpeechStatus.language === configuredSpeechLanguage &&
          queriedSpeechStatus.voice === configuredSpeechVoice
        ? queriedSpeechStatus.result
        : { status: !configuredSpeechModel && !catalogLoading ? 'unsupported' : 'loading' }

  useEffect(() => {
    if (recognitionOff) {
      setQueriedRecognitionStatus(undefined)
      return
    }
    if (hasConfiguredRecognitionModel && !configuredRecognitionModel) return
    if (installingRecognitionLocaleRef.current) return
    let current = true
    const inspection = recognitionInspectionRef.current.then(async () => {
      if (!current || installingRecognitionLocaleRef.current) return
      setQueriedRecognitionStatus(undefined)
      try {
        const resolved = await voiceService.resolveTranscriptionConfiguration(
          recognitionIsCloud
            ? { modelId: configuredRecognitionModel }
            : {
                modelId: configuredRecognitionModel,
                language: {
                  source: languageValue(recognitionLanguage)
                    ? TranscriptionLanguageSource.Explicit
                    : TranscriptionLanguageSource.Interface,
                  locale: effectiveRecognitionLanguage
                }
              }
        )
        if (!current || installingRecognitionLocaleRef.current) return
        if (!hasConfiguredRecognitionModel && (!resolved.modelId || isTranscriptionModelId(resolved.modelId)))
          setDefaultAsrModel(resolved.modelId)
        if (resolved.modelId)
          setQueriedRecognitionStatus({
            modelId: resolved.modelId,
            language: effectiveRecognitionLanguage,
            result: resolved.status
          })
      } catch (error) {
        logger.warn('Recognition configuration query failed', { error })
      }
    })
    recognitionInspectionRef.current = inspection
    trackSettingsInspection(pendingSettingsInspectionsRef.current, inspection)
    return () => {
      current = false
    }
  }, [
    recognitionOff,
    recognitionIsCloud,
    cloudRecognitionOption,
    configuredRecognitionModel,
    hasConfiguredRecognitionModel,
    recognitionLanguage,
    effectiveRecognitionLanguage,
    queryRevision,
    asrInstallationStatus
  ])

  useEffect(() => {
    if (installingRecognitionLocaleRef.current) return
    setQueriedSpeechStatus(undefined)
    setDefaultVoice(undefined)
    if (!configuredSpeechModel) return
    let current = true
    const query = { modelId: configuredSpeechModel, language: configuredSpeechLanguage, voice: configuredSpeechVoice }
    const inspection = speechStatusCheckRef.current.then(async () => {
      if (!current || installingRecognitionLocaleRef.current) return
      try {
        const resolved = await voiceService.resolveSpeechConfiguration({
          ...query,
          language: effectiveSpeechLanguage,
          speed: speechSpeed
        })
        if (current) {
          setQueriedSpeechStatus({ ...query, result: resolved.status })
          if (!configuredSpeechVoice) setDefaultVoice(resolved)
        }
        if (current && configuredSpeechVoice) {
          try {
            const automatic = await voiceService.resolveSpeechConfiguration({
              modelId: configuredSpeechModel,
              language: effectiveSpeechLanguage
            })
            if (current) setDefaultVoice(automatic)
          } catch {
            if (current) setDefaultVoice({ speed: 1, status: { status: 'failed', reason: 'operation_failed' } })
          }
        }
      } catch {
        if (current) {
          setQueriedSpeechStatus({ ...query, result: { status: 'failed', reason: 'operation_failed' } })
          setDefaultVoice({ speed: 1, status: { status: 'failed', reason: 'operation_failed' } })
        }
      }
    })
    speechStatusCheckRef.current = inspection
    trackSettingsInspection(pendingSettingsInspectionsRef.current, inspection)
    return () => {
      current = false
    }
  }, [
    configuredSpeechLanguage,
    cloudSpeechOption,
    configuredSpeechModel,
    configuredSpeechVoice,
    effectiveSpeechLanguage,
    speechSpeed,
    ttsInstallationStatus,
    queryRevision
  ])

  useEffect(() => {
    if (installingRecognitionLocaleRef.current) return
    let current = true
    setAsrLocales(undefined)
    if (
      effectiveRecognitionModel &&
      isTranscriptionModelId(effectiveRecognitionModel) &&
      recognitionDescriptor?.localeSelection
    ) {
      const inspection = voiceService.listTranscriptionLocales(effectiveRecognitionModel)
      trackSettingsInspection(pendingSettingsInspectionsRef.current, inspection)
      void inspection
        .then((result) => {
          if (current) setAsrLocales(result)
        })
        .catch((error) => {
          logger.warn('Voice catalog query failed', { error })
        })
    }
    return () => {
      current = false
    }
  }, [effectiveRecognitionModel, recognitionDescriptor, queryRevision])

  const speechModelAvailable = speechIsCloud
    ? Boolean(cloudSpeechOption)
    : Boolean(configuredSpeechModel && models.some((model) => model.id === configuredSpeechModel))

  useEffect(() => {
    if (installingRecognitionLocaleRef.current) return
    let current = true
    setVoices([])
    setVoicesLoading(false)
    if (configuredSpeechModel && speechModelAvailable) {
      setVoicesLoading(true)
      const inspection = voiceService.listVoices(configuredSpeechModel)
      trackSettingsInspection(pendingSettingsInspectionsRef.current, inspection)
      void inspection
        .then((result) => {
          if (current) setVoices(result)
        })
        .catch((error) => {
          logger.warn('Voice catalog query failed', { error })
        })
        .finally(() => {
          if (current) setVoicesLoading(false)
        })
    }
    return () => {
      current = false
    }
  }, [configuredSpeechModel, queryRevision, speechModelAvailable])

  useEffect(() => {
    if (speech.phase === 'idle' && realtimeVoiceCatalog?.transientError) {
      setRealtimeVoiceRetryTick((tick) => tick + 1)
    }
  }, [speech.phase, realtimeVoiceCatalog?.transientError])

  useEffect(() => {
    if (installingRecognitionLocaleRef.current) return
    setRealtimeVoiceCatalog(undefined)
    if (!availableRealtimeModel) return
    let current = true
    const inspection = voiceService.listVoices(availableRealtimeModel)
    trackSettingsInspection(pendingSettingsInspectionsRef.current, inspection)
    void inspection
      .then((voices) => {
        if (current) setRealtimeVoiceCatalog({ modelId: availableRealtimeModel, voices })
      })
      .catch((error) => {
        logger.warn('Realtime voice catalog query failed', { error })
        const transientError =
          error instanceof VoiceDomainError && (error.reason === 'busy' || error.reason === 'aborted')
        if (current) {
          setRealtimeVoiceCatalog(
            transientError
              ? { modelId: availableRealtimeModel, transientError: true }
              : { modelId: availableRealtimeModel, voices: [] }
          )
        }
      })
    return () => {
      current = false
    }
  }, [availableRealtimeModel, queryRevision, realtimeVoiceRetryTick])

  useEffect(() => {
    let disposed = false
    const refresh = () => {
      const query = ++microphoneQueryGeneration.current
      void enumerateAudioDeviceGroups()
        .then(({ microphones: inputs, outputs }) => {
          if (disposed || query !== microphoneQueryGeneration.current) return
          setMicrophones(inputs)
          setAudioOutputs(outputs)
          setMicrophonesFailed(false)
        })
        .catch(() => {
          if (!disposed && query === microphoneQueryGeneration.current) {
            setMicrophonesFailed(true)
            setAudioOutputs([])
          }
        })
    }
    refresh()
    const unsubscribe = subscribeMicrophoneChanges(refresh)
    window.addEventListener('focus', refresh)
    return () => {
      disposed = true
      unsubscribe()
      window.removeEventListener('focus', refresh)
    }
  }, [queryRevision])

  useEffect(
    () => () => {
      microphoneAuthorization.current?.abort()
    },
    []
  )

  const toggleMicrophoneTest = async () => {
    if (microphoneAuthorization.current) {
      microphoneAuthorization.current.abort()
      return
    }
    const controller = new AbortController()
    microphoneAuthorization.current = controller
    setTestingMicrophone(true)
    setMicrophoneReady(false)
    setMicrophoneError(undefined)
    try {
      await voiceService.testMicrophone(
        controller.signal,
        microphoneDeviceId,
        (devices) => {
          if (controller.signal.aborted) return
          ++microphoneQueryGeneration.current
          setMicrophones(devices)
          setMicrophonesFailed(false)
          setMicrophoneReady(true)
          setMicrophoneStatus('granted')
        },
        setMicrophoneLevel
      )
    } catch (error) {
      if (!controller.signal.aborted)
        setMicrophoneError(error instanceof VoiceDomainError ? error.reason : 'recording_failed')
    } finally {
      if (microphoneAuthorization.current === controller) {
        microphoneAuthorization.current = null
        setTestingMicrophone(false)
        setMicrophoneLevel(0)
      }
    }
  }

  const microphonePermissionFailed = microphoneError === 'microphone_permission'
  const needsMicrophoneRecovery =
    microphonePermissionFailed || microphoneStatus === 'denied' || microphoneStatus === 'restricted'

  useEffect(() => {
    if (!needsMicrophoneRecovery) return
    let current = true
    let refreshPending = false

    const refreshMicrophoneStatus = () => {
      if (refreshPending) return
      refreshPending = true
      void voiceService
        .getMicrophoneStatus()
        .then((status) => {
          if (!current) return
          setMicrophoneStatus(status)
          if (status !== 'granted') return
          setMicrophoneError(undefined)
        })
        .catch(() => {
          if (current) setActionFailed(true)
        })
        .finally(() => {
          refreshPending = false
        })
    }

    if (microphonePermissionFailed) refreshMicrophoneStatus()
    window.addEventListener('focus', refreshMicrophoneStatus)
    return () => {
      current = false
      window.removeEventListener('focus', refreshMicrophoneStatus)
    }
  }, [microphonePermissionFailed, needsMicrophoneRecovery])

  const transcriptionModels = models.filter((model) => isTranscriptionModelId(model.id))
  const speechModels = models.filter((model) => isSpeechModelId(model.id))
  const canOpenMicrophoneSettings = needsMicrophoneRecovery
  const speechBusy = previewLoading || ['generating', 'ready', 'playing', 'paused'].includes(speech.phase)
  const speechError = previewFailure?.snapshot === speech ? previewFailure.reason : speech.error

  useEffect(() => {
    const refresh = () => setQueryRevision((revision) => revision + 1)
    window.addEventListener('focus', refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      localeSelectionGeneration.current += 1
    }
  }, [])

  const openSystemVoiceSettings = () => {
    setActionFailed(false)
    void voiceService.openSystemVoiceSettings().catch(() => setActionFailed(true))
  }

  const needsLocaleInstallation = (value: string) => {
    const locale = value === EMPTY_VALUE ? defaultLanguage : value
    return (
      recognitionDescriptor?.resourceOperations.includes(VoiceResourceOperation.InstallLocale) &&
      asrLocales?.supported.includes(locale) &&
      !asrLocales.installed.includes(locale)
    )
  }

  const selectRecognitionLanguage = async (value: string) => {
    if (value === SYSTEM_SETTINGS_VALUE) {
      openSystemVoiceSettings()
      return
    }
    if (localeSelectionPending.current) return
    const install = value.startsWith(INSTALL_LOCALE_PREFIX)
    const selection = install ? value.slice(INSTALL_LOCALE_PREFIX.length) : value
    const language = selection === EMPTY_VALUE || selection === 'auto' ? '' : selection
    const modelId = effectiveRecognitionModel
    const generation = ++localeSelectionGeneration.current
    localeSelectionPending.current = true
    if (install) installingRecognitionLocaleRef.current = true
    setInstallingLocale(install)
    setActionFailed(false)
    try {
      await setRecognitionPreferences({ language })
      if (generation !== localeSelectionGeneration.current) return
      if (install && modelId && isTranscriptionModelId(modelId)) {
        await settleSettingsInspections(pendingSettingsInspectionsRef.current)
        if (generation !== localeSelectionGeneration.current) return
        await voiceService.installTranscriptionAsset({
          modelId,
          language: language || defaultLanguage,
          source: 'settings'
        }).result
      }
    } catch (error) {
      if (generation === localeSelectionGeneration.current)
        setActionFailed(error instanceof VoiceDomainError ? error.reason : true)
    } finally {
      // Activity suspends effects without discarding the operation's pending state.
      installingRecognitionLocaleRef.current = false
      localeSelectionPending.current = false
      setInstallingLocale(false)
      if (install && modelId) setQueryRevision((revision) => revision + 1)
    }
  }

  const savePreference = (write: () => Promise<void>) => {
    setActionFailed(false)
    try {
      void write().catch(() => setActionFailed(true))
    } catch {
      setActionFailed(true)
    }
  }

  const togglePreview = async () => {
    setActionFailed(false)
    setPreviewFailure(undefined)
    previewController.current?.abort()
    previewController.current = null
    if (previewLoading) {
      setPreviewLoading(false)
      return
    }
    const controller = new AbortController()
    previewController.current = controller
    try {
      if (speechBusy) {
        await speechPlaybackService.stop()
        return
      }
      setPreviewLoading(true)
      const sampleLanguage = previewSampleCatalog(effectiveSpeechLanguage)
      await i18n.loadLanguages(sampleLanguage)
      controller.signal.throwIfAborted()
      await speechPlaybackService.start({
        text: i18n.getFixedT(sampleLanguage)('settings.voice.speech.sample'),
        trigger: 'manual',
        sourceLabel: 'preview',
        sourceEntityId: 'voice-settings',
        signal: controller.signal
      })
    } catch (error) {
      if (controller.signal.aborted || previewController.current !== controller) return
      const reason = error instanceof VoiceDomainError ? error.reason : 'operation_failed'
      if (reason !== 'aborted') setPreviewFailure({ snapshot: speechPlaybackService.getSnapshot(), reason })
    } finally {
      if (previewController.current === controller) {
        previewController.current = null
        setPreviewLoading(false)
      }
    }
  }

  const confirmCloudAutoRead = (focusOnClose?: () => void) =>
    popup.confirm({
      title: t('settings.voice.auto_read.cloud_disclosure.title'),
      content: t('settings.voice.auto_read.cloud_disclosure.content'),
      okText: t('common.confirm'),
      cancelText: t('common.cancel'),
      centered: true,
      focusOnClose
    })

  const updateAutoRead = async (enabled: boolean) => {
    setActionFailed(false)
    try {
      if (!enabled) {
        await setAutoRead(false)
        return
      }
      if (speechIsCloud) {
        if (!(await confirmCloudAutoRead(() => autoReadRef.current?.focus()))) return
      } else if (!disclosureConfirmed) {
        const confirmed = await popup.confirm({
          title: t('settings.voice.auto_read.disclosure.title'),
          content: t('settings.voice.auto_read.disclosure.content'),
          okText: t('common.confirm'),
          cancelText: t('common.cancel'),
          centered: true,
          focusOnClose: () => autoReadRef.current?.focus()
        })
        if (!confirmed) return
        await setDisclosureConfirmed(true)
      }
      await setAutoRead(true)
    } catch {
      setActionFailed(true)
    }
  }

  const recognitionStatusText = t(
    installingLocale
      ? 'settings.voice.status.installing'
      : recognitionIsCloud
        ? cloudStatusKey(recognitionStatus)
        : recognitionStatusKey(recognitionStatus)
  )

  const selectorClassName = cn(settingsControlClasses.model, 'ml-auto [&_[data-slot=select-value]]:truncate')
  const recognitionLanguageDisabled =
    recognitionOff ||
    installingLocale ||
    (automaticLanguage ? !incompatibleLanguage : !recognitionDescriptor?.localeSelection || !asrLocales)

  return (
    <SettingsContentColumn theme={theme} className="[&_[data-slot=select-trigger]]:max-w-full">
      <SettingsPageHeader
        title={t('settings.voice.title')}
        description={t('settings.voice.description')}
        className="mb-5"
      />
      <SettingGroup theme={theme} variant="plain" className={cn(settingsFlatGroupClassName, 'mt-6')}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.voice.recognition.title')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-voice-microphone" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.voice.microphone.label')}</SettingRowTitle>
          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
            <Button variant="outline" size="sm" className="h-8" onClick={() => void toggleMicrophoneTest()}>
              {testingMicrophone ? <Square className="size-4" /> : <Mic className="size-4" />}
              {t(testingMicrophone ? 'settings.voice.microphone.stop_test' : 'settings.voice.microphone.test')}
            </Button>
            <Select
              disabled={testingMicrophone}
              value={microphoneDeviceId ?? EMPTY_VALUE}
              onValueChange={(value) =>
                savePreference(() => setMicrophoneDeviceId(value === EMPTY_VALUE ? null : value))
              }>
              <SelectTrigger size="sm" className={selectorClassName} aria-label={t('settings.voice.microphone.label')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={EMPTY_VALUE}>{t('settings.voice.microphone.system_default')}</SelectItem>
                {microphones.map((device, index) => (
                  <SelectItem key={device.deviceId} value={device.deviceId}>
                    {device.label || t('settings.voice.microphone.unnamed', { number: index + 1 })}
                  </SelectItem>
                ))}
                {microphoneDeviceId && !microphones.some((device) => device.deviceId === microphoneDeviceId) ? (
                  <SelectItem value={microphoneDeviceId} disabled>
                    {t(
                      microphoneStatus === 'granted'
                        ? 'settings.voice.status.microphone_unavailable'
                        : 'settings.voice.microphone.permission_required'
                    )}
                  </SelectItem>
                ) : null}
              </SelectContent>
            </Select>
          </div>
        </SettingRow>
        {testingMicrophone || microphoneError || microphonesFailed ? (
          <div className="space-y-3 pt-3">
            <div role="status" className="text-sm text-muted-foreground">
              {testingMicrophone
                ? t(microphoneReady ? 'settings.voice.microphone.listening' : 'settings.voice.dictation.phase.starting')
                : null}
            </div>
            {testingMicrophone && microphoneReady ? (
              <meter
                min={0}
                max={100}
                value={microphoneLevel}
                aria-label={t('settings.voice.microphone.level')}
                className="h-3 w-full accent-primary"
              />
            ) : null}
            {microphoneError || microphonesFailed ? (
              <p role="alert" className="text-sm text-destructive">
                {t(errorKey(microphoneError ?? 'operation_failed'))}
              </p>
            ) : null}
          </div>
        ) : null}
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-voice-recognition-model" className="scroll-mt-6">
          <SettingRowTitle>
            {t('settings.voice.recognition.model')}
            {!recognitionOff && (
              <>
                <HelpTooltip content={recognitionStatusText} />
                <span id="setting-voice-recognition-status" role="status" className="sr-only">
                  {recognitionStatusText}
                </span>
              </>
            )}
          </SettingRowTitle>
          <Select
            value={recognitionOff ? VOICE_RECOGNITION_OFF : recognitionModel || EMPTY_VALUE}
            disabled={installingLocale}
            onValueChange={(value) => {
              if (value.startsWith(DOWNLOAD_MODEL_PREFIX)) {
                const selected = value.slice(DOWNLOAD_MODEL_PREFIX.length)
                const bundleId = Object.entries(DOWNLOADABLE_TRANSCRIPTION_BUNDLES).find(([id]) => id === selected)?.[1]
                if (bundleId)
                  void navigate({
                    to: '/settings/local-models',
                    hash: bundleId === 'funasr-nano-int8' ? 'voice-resources' : bundleId
                  }).catch(() => setActionFailed(true))
                return
              }
              savePreference(async () => {
                const modelId = value === EMPTY_VALUE ? '' : value
                await setRecognitionPreferences({
                  modelId,
                  ...(models.find((model) => model.id === modelId)?.localeSelection === null && { language: '' })
                })
              })
            }}>
            <SelectTrigger size="sm" className={selectorClassName} aria-label={t('settings.voice.recognition.model')}>
              <SelectValue>
                {recognitionModel && recognitionDescriptor?.resourceOperations.includes(VoiceResourceOperation.Download)
                  ? t(MODEL_LABEL_KEYS[recognitionDescriptor.id])
                  : undefined}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={VOICE_RECOGNITION_OFF}>{t('settings.voice.recognition.off')}</SelectItem>
              <SelectItem value={EMPTY_VALUE}>
                {t('settings.voice.automatic')}
                {!recognitionModel && defaultAsrModel ? ` · ${t(MODEL_LABEL_KEYS[defaultAsrModel])}` : ''}
              </SelectItem>
              {!recognitionOff &&
              recognitionModel &&
              !cloudRecognitionOption &&
              !transcriptionModels.some((model) => model.id === recognitionModel) ? (
                <SelectItem value={recognitionModel} disabled>
                  {isTranscriptionModelId(recognitionModel) ? t(MODEL_LABEL_KEYS[recognitionModel]) : recognitionModel}{' '}
                  —{' '}
                  {t(
                    recognitionIsCloud
                      ? 'settings.voice.status.cloud_model_unavailable'
                      : 'settings.voice.status.unsupported'
                  )}
                </SelectItem>
              ) : null}
              <SelectGroup>
                {transcriptionModels.length > 0 && <SelectLabel>{t('settings.voice.model.local')}</SelectLabel>}
                {transcriptionModels.map((model) => {
                  const downloadable = model.resourceOperations.includes(VoiceResourceOperation.Download)
                  const status = downloadableModelStatuses[model.id as LocalTranscriptionModelId]
                  const needsDownload = downloadable && status && status.status !== 'ready'
                  return (
                    <SelectItem
                      key={model.id}
                      value={needsDownload ? `${DOWNLOAD_MODEL_PREFIX}${model.id}` : model.id}
                      disabled={downloadable && !status}
                      className="group/model cursor-pointer hover:bg-accent data-[highlighted]:bg-accent [&>span:last-child]:flex-1">
                      <span>{t(MODEL_LABEL_KEYS[model.id])}</span>
                      {downloadable && status?.status !== 'ready' ? (
                        <span className="ml-auto inline-flex items-center gap-1 text-link group-hover/model:underline group-data-[highlighted]/model:underline">
                          <Download className="size-3" aria-hidden="true" />
                          {t(
                            !status
                              ? 'common.loading'
                              : status.status === 'installing'
                                ? 'settings.dependencies.localModels.status.downloading'
                                : 'settings.dependencies.localModels.download'
                          )}
                        </span>
                      ) : null}
                    </SelectItem>
                  )
                })}
              </SelectGroup>
              {cloudTranscriptionModels.length > 0 && (
                <SelectGroup>
                  <SelectLabel>{t('settings.voice.model.cloud')}</SelectLabel>
                  {cloudTranscriptionModels.map(({ value, label }) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              )}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-voice-recognition-language" className="scroll-mt-6">
          <SettingRowTitle className={recognitionLanguageDisabled ? 'text-muted-foreground' : undefined}>
            {t('common.language')}
          </SettingRowTitle>
          <Select
            value={
              automaticLanguage ? (incompatibleLanguage ?? 'auto') : (languageValue(recognitionLanguage) ?? EMPTY_VALUE)
            }
            disabled={recognitionLanguageDisabled}
            onValueChange={(value) => void selectRecognitionLanguage(value)}>
            <SelectTrigger
              size="sm"
              className={selectorClassName}
              aria-label={t('settings.voice.recognition.language')}>
              <SelectValue placeholder={t('common.select')}>
                {automaticLanguage
                  ? undefined
                  : recognitionLanguageOptions.find(
                      (option) => option.value === (languageValue(recognitionLanguage) ?? EMPTY_VALUE)
                    )?.label}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {automaticLanguage ? (
                <>
                  <SelectItem value="auto">{t('settings.voice.language.auto_detect')}</SelectItem>
                  {incompatibleLanguage ? (
                    <SelectItem value={incompatibleLanguage} disabled>
                      {incompatibleLanguage} — {t('settings.voice.status.unsupported')}
                    </SelectItem>
                  ) : null}
                </>
              ) : (
                recognitionLanguageOptions.map((option) => (
                  <SelectItem
                    key={option.value}
                    className="group/locale cursor-pointer hover:bg-accent data-[highlighted]:bg-accent"
                    value={
                      needsLocaleInstallation(option.value) ? `${INSTALL_LOCALE_PREFIX}${option.value}` : option.value
                    }
                    disabled={option.disabled}>
                    <span>{option.label}</span>
                    {needsLocaleInstallation(option.value) ? (
                      <span className="inline-flex items-center gap-1 text-link group-hover/locale:underline group-data-[highlighted]/locale:underline">
                        <Download className="size-3" aria-hidden="true" />
                        {t('settings.dependencies.localModels.download')}
                      </span>
                    ) : null}
                  </SelectItem>
                ))
              )}
              {!automaticLanguage &&
              recognitionDescriptor &&
              !recognitionDescriptor.resourceOperations.includes(VoiceResourceOperation.InstallLocale) &&
              !recognitionDescriptor.resourceOperations.includes(VoiceResourceOperation.Download) ? (
                <>
                  <SelectSeparator />
                  <SelectItem value={SYSTEM_SETTINGS_VALUE}>{t('settings.voice.resources.open_settings')}</SelectItem>
                </>
              ) : null}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <DictationShortcutSettings disabled={recognitionOff} />
        {canOpenMicrophoneSettings ? (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <SettingRowTitle>{t('settings.voice.microphone.denied')}</SettingRowTitle>
              <Button
                variant="outline"
                size="sm"
                className="ml-auto h-8"
                onClick={() => {
                  setActionFailed(false)
                  void voiceService.openMicrophoneSettings().catch(() => setActionFailed(true))
                }}>
                {t('settings.voice.microphone.open_settings')}
              </Button>
            </SettingRow>
          </>
        ) : null}
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>

      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.voice.speech.title')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-voice-speech-model" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.voice.speech.model')}</SettingRowTitle>
          {speechModels.length === 1 &&
          !cloudSpeechModels.length &&
          (!speechModel || speechModel === speechModels[0].id) &&
          !speechModels[0].resourceOperations.includes(VoiceResourceOperation.Download) ? (
            <span className="text-sm text-muted-foreground">{t(MODEL_LABEL_KEYS[speechModels[0].id])}</span>
          ) : (
            <Select
              value={speechModel || EMPTY_VALUE}
              onValueChange={(value) => {
                if (value.startsWith(DOWNLOAD_MODEL_PREFIX)) {
                  const modelId = value.slice(DOWNLOAD_MODEL_PREFIX.length)
                  if (modelId in DOWNLOADABLE_SPEECH_BUNDLES) {
                    void navigate({
                      to: '/settings/local-models',
                      hash: DOWNLOADABLE_SPEECH_BUNDLES[modelId as keyof typeof DOWNLOADABLE_SPEECH_BUNDLES]
                    }).catch(() => setActionFailed(true))
                  }
                  return
                }
                savePreference(async () => {
                  if (autoRead && isCloudVoiceModelId(value) && !(await confirmCloudAutoRead())) return
                  await setSpeechPreferences({ modelId: value === EMPTY_VALUE ? '' : value, voiceId: '' })
                })
              }}>
              <SelectTrigger size="sm" className={selectorClassName} aria-label={t('settings.voice.speech.model')}>
                <SelectValue>
                  {speechModel && isSpeechModelId(speechModel) ? t(MODEL_LABEL_KEYS[speechModel]) : undefined}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={EMPTY_VALUE}>
                  {t('settings.voice.automatic')}
                  {!speechModel && defaultSpeechModel ? ` · ${t(MODEL_LABEL_KEYS[defaultSpeechModel])}` : ''}
                </SelectItem>
                {speechModel && !cloudSpeechOption && !speechModels.some((model) => model.id === speechModel) ? (
                  <SelectItem value={speechModel} disabled>
                    {isSpeechModelId(speechModel) ? t(MODEL_LABEL_KEYS[speechModel]) : speechModel} —{' '}
                    {t(
                      speechIsCloud
                        ? 'settings.voice.status.cloud_model_unavailable'
                        : 'settings.voice.status.unsupported'
                    )}
                  </SelectItem>
                ) : null}
                <SelectGroup>
                  {speechModels.length > 0 && <SelectLabel>{t('settings.voice.model.local')}</SelectLabel>}
                  {speechModels.map((model) => {
                    const downloadable = model.resourceOperations.includes(VoiceResourceOperation.Download)
                    const status = downloadableModelStatuses[model.id]
                    const needsDownload = downloadable && status?.status !== 'ready'
                    return (
                      <SelectItem
                        key={model.id}
                        value={needsDownload ? `${DOWNLOAD_MODEL_PREFIX}${model.id}` : model.id}
                        disabled={downloadable && !status}>
                        {t(MODEL_LABEL_KEYS[model.id])}
                        {needsDownload ? (
                          <span className="ml-2 inline-flex items-center gap-1 text-link">
                            <Download className="size-3" aria-hidden="true" />
                            {t(
                              status?.status === 'installing'
                                ? 'settings.dependencies.localModels.status.downloading'
                                : 'settings.dependencies.localModels.download'
                            )}
                          </span>
                        ) : null}
                      </SelectItem>
                    )
                  })}
                </SelectGroup>
                {cloudSpeechModels.length > 0 && (
                  <SelectGroup>
                    <SelectLabel>{t('settings.voice.model.cloud')}</SelectLabel>
                    {cloudSpeechModels.map(({ value, label }) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                )}
              </SelectContent>
            </Select>
          )}
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-voice-speech-language" className="scroll-mt-6">
          <SettingRowTitle>{t('common.language')}</SettingRowTitle>
          <Select
            value={languageValue(speechLanguage) ?? EMPTY_VALUE}
            onValueChange={(value) => {
              if (value === SYSTEM_SETTINGS_VALUE) {
                openSystemVoiceSettings()
                return
              }
              const language = value === EMPTY_VALUE ? '' : value
              savePreference(() => setSpeechPreferences({ language }))
            }}>
            <SelectTrigger size="sm" className={selectorClassName} aria-label={t('settings.voice.speech.language')}>
              <SelectValue placeholder={t('common.select')} />
            </SelectTrigger>
            <SelectContent>
              {speechLanguageOptions.map((option) => (
                <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
                  {option.label}
                </SelectItem>
              ))}
              {configuredSpeechModel === APPLE_TTS_MODEL_ID || configuredSpeechModel === WINDOWS_TTS_MODEL_ID ? (
                <>
                  <SelectSeparator />
                  <SelectItem value={SYSTEM_SETTINGS_VALUE}>{t('settings.voice.resources.open_settings')}</SelectItem>
                </>
              ) : null}
            </SelectContent>
          </Select>
        </SettingRow>
        {effectiveSpeechLanguage ? (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow id="setting-voice-speech-voice" className="scroll-mt-6">
              <SettingRowTitle>{t('settings.voice.speech.voice')}</SettingRowTitle>
              <Select
                value={speechVoice || EMPTY_VALUE}
                onValueChange={(value) => {
                  savePreference(() =>
                    setSpeechPreferences({
                      voiceId: value === EMPTY_VALUE ? '' : value
                    })
                  )
                }}>
                <SelectTrigger size="sm" className={selectorClassName} aria-label={t('settings.voice.speech.voice')}>
                  <SelectValue placeholder={t('common.select')} />
                </SelectTrigger>
                <SelectContent>
                  {speechVoiceOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingRow>
          </>
        ) : null}
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-voice-speech-speed" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.voice.speech.speed')}</SettingRowTitle>
          <InputNumber
            className={cn(settingsControlClasses.compact, 'ml-auto h-8 text-right')}
            aria-label={t('settings.voice.speech.speed')}
            min={speedRange.min}
            max={speedRange.max}
            step={0.1}
            value={speechSpeed}
            onBlur={(value) => {
              const next = value ?? 1
              if (next === speechSpeed) return
              savePreference(() => setSpeechSpeed(next))
            }}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <div
          id="setting-voice-speech-test"
          role="group"
          aria-label={t('settings.voice.action.play_preview')}
          className="scroll-mt-6 space-y-3">
          <SettingRow id="setting-voice-speech-status">
            <span role="status" data-testid="speech-status" className="text-sm text-muted-foreground">
              {t(speechIsCloud ? cloudStatusKey(speechStatus) : statusKey(speechStatus))}
            </span>
            <Button
              size="sm"
              className="ml-auto h-8"
              aria-describedby={speechError ? 'voice-speech-error' : undefined}
              disabled={!speechBusy && (!configuredSpeechModel || speechStatus.status !== 'ready')}
              onClick={togglePreview}>
              {speechBusy ? <Square className="size-4" /> : <Play className="size-4" />}
              {t(speechBusy ? 'common.stop' : 'settings.voice.action.play_preview')}
            </Button>
          </SettingRow>
          {speechError ? (
            <p id="voice-speech-error" role="alert" className="text-sm text-error">
              {t(errorKey(speechError))}
            </p>
          ) : null}
        </div>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-voice-auto-read" className="scroll-mt-6">
          <SettingRowTitle className="gap-1">
            <span>{t('settings.voice.auto_read.label')}</span>
            <HelpTooltip content={t('settings.voice.auto_read.description')} placement="right" />
          </SettingRowTitle>
          <Switch
            ref={autoReadRef}
            aria-label={t('settings.voice.auto_read.label')}
            checked={autoRead}
            onCheckedChange={(enabled) => void updateAutoRead(enabled)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>

      <SettingGroup theme={theme}>
        <SettingTitle>{t('settings.voice.realtime.title')}</SettingTitle>
        <SettingDivider />
        <SettingRow id="setting-voice-realtime-model" className="scroll-mt-6 flex-wrap gap-3">
          <SettingRowTitle>{t('settings.voice.realtime.model')}</SettingRowTitle>
          <div className="flex max-w-full flex-wrap items-center justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void navigate({ to: '/settings/provider' }).catch(() => setActionFailed(true))}>
              {t('settings.voice.realtime.open_providers')}
            </Button>
            <Select
              value={realtimeModel || (realtimeModels.length > 0 ? EMPTY_VALUE : '')}
              disabled={!realtimeModel && !realtimeModels.length}
              onValueChange={(value) =>
                savePreference(() =>
                  setRealtimeModelPreferences({ modelId: value === EMPTY_VALUE ? '' : value, voiceId: '' })
                )
              }>
              <SelectTrigger
                variant="ghost"
                size="sm"
                className={settingsControlClasses.select}
                aria-label={t('settings.voice.realtime.model')}>
                <SelectValue
                  placeholder={t(cloudModelsLoading ? 'common.loading' : 'settings.voice.realtime.no_models')}>
                  {cloudModelsLoading && !availableRealtimeModel ? t('common.loading') : undefined}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={EMPTY_VALUE}>{t('common.none')}</SelectItem>
                {unavailableRealtimeModel && (
                  <SelectItem value={realtimeModel} disabled>
                    {t('settings.voice.status.cloud_model_unavailable')}
                  </SelectItem>
                )}
                {realtimeModels.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </SettingRow>
        {unavailableRealtimeModel && (
          <p role="status" className="mt-1 text-sm text-muted-foreground">
            {t('settings.voice.realtime.reselect_model')}
          </p>
        )}
        <SettingDivider />
        <SettingRow id="setting-voice-realtime-voice" className="scroll-mt-6 flex-wrap gap-3">
          <SettingRowTitle>{t('settings.voice.realtime.voice')}</SettingRowTitle>
          <Select
            value={realtimeVoice || EMPTY_VALUE}
            disabled={!availableRealtimeModel || !realtimeVoices?.length}
            onValueChange={(value) =>
              savePreference(() => setRealtimeModelPreferences({ voiceId: value === EMPTY_VALUE ? '' : value }))
            }>
            <SelectTrigger
              variant="ghost"
              size="sm"
              className={settingsControlClasses.select}
              aria-label={t('settings.voice.realtime.voice')}>
              <SelectValue>
                {availableRealtimeModel && !realtimeVoices?.length
                  ? t(realtimeVoices ? 'settings.voice.status.failed' : 'common.loading')
                  : undefined}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={EMPTY_VALUE}>{t('settings.voice.automatic')}</SelectItem>
              {realtimeVoice && !realtimeVoices?.some(({ id }) => id === realtimeVoice) && (
                <SelectItem value={realtimeVoice} disabled>
                  {t('settings.voice.status.failed')}
                </SelectItem>
              )}
              {realtimeVoices?.map(({ id, name }) => (
                <SelectItem key={id} value={id}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <RealtimeVoicePreferences
          vendorId={realtimeOption?.vendor}
          modelId={realtimeOption?.apiModelId}
          savePreference={savePreference}
        />
        <SettingDivider />
        <SettingRow id="setting-voice-realtime-output-device" className="scroll-mt-6 flex-wrap gap-3">
          <SettingRowTitle>{t('settings.voice.realtime.output_device')}</SettingRowTitle>
          <Select
            value={outputDeviceId ?? EMPTY_VALUE}
            onValueChange={(value) => savePreference(() => setOutputDeviceId(value === EMPTY_VALUE ? null : value))}>
            <SelectTrigger
              variant="ghost"
              size="sm"
              className={settingsControlClasses.select}
              aria-label={t('settings.voice.realtime.output_device')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={EMPTY_VALUE}>{t('settings.voice.microphone.system_default')}</SelectItem>
              {audioOutputs.map(({ deviceId, label }, index) => (
                <SelectItem key={deviceId} value={deviceId}>
                  {label || t('settings.voice.realtime.unnamed_output_device', { number: index + 1 })}
                </SelectItem>
              ))}
              {outputDeviceId && !audioOutputs.some(({ deviceId }) => deviceId === outputDeviceId) && (
                <SelectItem value={outputDeviceId} disabled>
                  {t('settings.voice.realtime.output_device_unavailable')}
                </SelectItem>
              )}
            </SelectContent>
          </Select>
        </SettingRow>
      </SettingGroup>

      {actionFailed ? (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {t(errorKey(actionFailed))}
        </p>
      ) : null}
    </SettingsContentColumn>
  )
}

export default VoiceSettings
