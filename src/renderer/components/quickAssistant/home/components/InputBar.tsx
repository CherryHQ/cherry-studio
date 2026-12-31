import { Copy, CornerDownLeft, LoaderCircle, RotateCcw, Trash2, X } from 'lucide-react'
import React, { useEffect, useRef, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input, VoiceInputIcon } from '@cherrystudio/ui'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import { useDictationBusy } from '@renderer/hooks/useDictationBusy'
import { useDictationEnabled } from '@renderer/hooks/useDictationEnabled'
import { useTimer } from '@renderer/hooks/useTimer'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { dictationService, voiceTargetManager } from '@renderer/services/voice'
import type { DictationErrorCategory, DictationPhase } from '@renderer/services/voice'
import { cn } from '@renderer/utils/style'
import type { Model } from '@shared/data/types/model'

const errorTranslationKeys: Partial<Record<DictationErrorCategory, string>> = {
  model_required: 'settings.voice.status.unconfigured',
  voice_unavailable: 'settings.voice.status.voice_unavailable',
  unsupported: 'settings.voice.status.unsupported',
  asset_required: 'settings.voice.status.asset_required',
  locale_limit_reached: 'settings.voice.status.locale_limit_reached',
  microphone_permission: 'settings.voice.microphone.denied',
  operation_failed: 'settings.voice.status.operation_failed',
  recording_failed: 'settings.voice.status.recording_failed',
  microphone_unavailable: 'settings.voice.status.microphone_unavailable',
  microphone_unreadable: 'settings.voice.status.microphone_unreadable',
  transcription_failed: 'settings.voice.status.operation_failed',
  clipboard_failed: 'settings.voice.status.operation_failed',
  preparation_failed: 'settings.voice.dictation.preparation_failed'
}

const settingsRecoveryErrors = new Set<DictationErrorCategory>([
  'model_required',
  'voice_unavailable',
  'unsupported',
  'asset_required',
  'locale_limit_reached',
  'microphone_permission',
  'microphone_unavailable',
  'microphone_unreadable'
])

const phaseTranslationKeys: Record<Exclude<DictationPhase, 'idle'>, string> = {
  starting: 'settings.voice.dictation.phase.starting',
  recording: 'settings.voice.dictation.phase.recording',
  recorded: 'settings.voice.dictation.phase.recorded',
  stopping: 'settings.voice.dictation.phase.stopping',
  transcribing: 'settings.voice.dictation.phase.transcribing',
  failed: 'settings.voice.dictation.phase.failed',
  recovery: 'settings.voice.dictation.phase.recovery'
}

interface InputBarProps {
  text: string
  model?: Model
  placeholder: string
  loading: boolean
  inputRef?: React.RefObject<HTMLInputElement | null>
  dictationTargetId?: string
  handleKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void
  handleChange: (e: React.ChangeEvent<HTMLInputElement>) => void
}

const InputBar = ({
  ref,
  text,
  model,
  placeholder,
  loading,
  inputRef,
  dictationTargetId,
  handleKeyDown,
  handleChange
}: InputBarProps & { ref?: React.RefObject<HTMLDivElement | null> }) => {
  const localInputRef = useRef<HTMLInputElement>(null)
  const resolvedInputRef = inputRef ?? localInputRef
  const enabled = useDictationEnabled()
  const { t } = useTranslation()
  const { setTimeoutTimer } = useTimer()
  const dictation = useSyncExternalStore(dictationService.subscribe, dictationService.getSnapshot)
  const isBusy = useDictationBusy(dictation)
  useEffect(() => {
    if (loading) return undefined
    return setTimeoutTimer('focus', () => resolvedInputRef.current?.focus(), 0)
  }, [loading, resolvedInputRef, setTimeoutTimer])

  const startDictation = () => {
    if (!dictationTargetId || !voiceTargetManager.markCurrent(dictationTargetId)) return
    void dictationService.startScoped().result
  }

  const markDictationTarget = () => {
    if (dictationTargetId) voiceTargetManager.markCurrent(dictationTargetId)
  }

  const insertRecovery = () => {
    if (
      !dictationTargetId ||
      !voiceTargetManager.markCurrent(dictationTargetId) ||
      dictationService.insertRecovery() === 'unavailable'
    ) {
      toast.error(t('settings.voice.status.operation_failed'))
    }
  }

  const dictationStatus =
    dictation.phase === 'recording'
      ? `${t('settings.voice.dictation.phase.recording')} ${t('settings.voice.dictation.elapsed', {
          seconds: Math.floor(dictation.elapsedMs / 1_000)
        })}`
      : dictation.phase === 'idle'
        ? undefined
        : t(dictation.preparing ? 'settings.voice.dictation.phase.preparing' : phaseTranslationKeys[dictation.phase])
  const dictationError = dictation.error
    ? t(errorTranslationKeys[dictation.error] ?? 'settings.voice.status.failed')
    : ''
  const isActive = dictation.phase === 'starting' || dictation.phase === 'recording'
  const showVoiceButton = enabled && ((dictation.phase === 'idle' && Boolean(dictationTargetId)) || isActive)

  return (
    <div ref={ref} className="mt-2.5 flex items-center gap-2 [-webkit-app-region:no-drag]">
      {model && <ModelAvatar model={model} size={30} />}
      <Input
        ref={resolvedInputRef}
        value={text}
        placeholder={placeholder}
        autoFocus
        data-voice-target-id={dictationTargetId}
        onFocus={markDictationTarget}
        onPointerDown={markDictationTarget}
        onKeyDown={handleKeyDown}
        onChange={handleChange}
        className="h-auto rounded-none border-0 bg-transparent px-0 py-0 text-lg shadow-none [-webkit-app-region:no-drag] placeholder:text-muted-foreground focus-visible:border-transparent focus-visible:ring-0 focus-visible:outline-none dark:bg-transparent"
      />
      {enabled && dictationStatus && (
        <span role="status" className="text-xs text-muted-foreground">
          {dictationStatus}
          {dictationError && `: ${dictationError}`}
        </span>
      )}
      {showVoiceButton && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className={cn(
            isActive
              ? 'rounded-full bg-accent text-primary hover:text-primary focus-visible:text-primary disabled:opacity-100'
              : 'text-muted-foreground'
          )}
          aria-label={t(
            dictation.phase === 'recording' ? 'settings.voice.action.stop_recording' : 'chat.input.dictation.title'
          )}
          data-active={isActive || undefined}
          disabled={dictation.phase === 'idle' ? loading : dictation.phase === 'starting'}
          onClick={dictation.phase === 'recording' ? () => void dictationService.stop() : startDictation}>
          {isBusy ? (
            <LoaderCircle aria-hidden className="size-4 motion-safe:animate-spin" />
          ) : (
            <VoiceInputIcon listening={dictation.phase === 'recording'} className="size-4" />
          )}
        </Button>
      )}
      {enabled && isBusy && !isActive && (
        <LoaderCircle aria-hidden className="size-4 text-muted-foreground motion-safe:animate-spin" />
      )}
      {enabled && ['starting', 'recording', 'stopping', 'transcribing'].includes(dictation.phase) && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t('chat.input.dictation.action.cancel')}
          onClick={() => void dictationService.cancel()}>
          <X className="size-4" />
        </Button>
      )}
      {enabled && (dictation.phase === 'failed' || dictation.phase === 'recorded') && (
        <>
          {dictation.phase === 'recorded' && (
            <Button type="button" variant="ghost" size="sm" onClick={() => void dictationService.transcribeRecording()}>
              {t('settings.voice.action.transcribe')}
            </Button>
          )}
          {dictation.retryAvailable && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('settings.voice.action.retry')}
              onClick={() => void dictationService.retry()}>
              <RotateCcw className="size-4" />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('settings.voice.action.discard')}
            onClick={() => void dictationService.discard()}>
            <Trash2 className="size-4" />
          </Button>
          {dictation.error && settingsRecoveryErrors.has(dictation.error) && (
            <Button type="button" variant="ghost" size="sm" onClick={() => openSettingsTab('/settings/voice')}>
              {t('settings.voice.action.open_settings')}
            </Button>
          )}
        </>
      )}
      {enabled && dictation.phase === 'recovery' && (
        <>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('settings.voice.action.insert_recovery')}
            onClick={insertRecovery}>
            <CornerDownLeft className="size-4" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('chat.input.dictation.action.copy_recovery')}
            onClick={() => void dictationService.copyRecovery()}>
            <Copy className="size-4" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('settings.voice.action.discard')}
            onClick={() => void dictationService.discard()}>
            <Trash2 className="size-4" />
          </Button>
        </>
      )}
    </div>
  )
}
InputBar.displayName = 'InputBar'

export default InputBar
