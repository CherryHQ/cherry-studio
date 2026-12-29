import { ChevronDown, RotateCcw, SlidersHorizontal, Sparkles, X } from 'lucide-react'
import { type ComponentProps, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Divider,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  NormalTooltip,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Slider,
  Switch,
  Textarea
} from '@cherrystudio/ui'
import { useDataChange, useQuery } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { openResourceEditDialog } from '@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { ListPromptsQueryParams } from '@shared/data/api/schemas/prompts'
import { type Assistant, DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import type { Model } from '@shared/data/types/model'
import { hasTopicSettingsOverrides, normalizeTopicSettings, type TopicSettings } from '@shared/data/types/topic'
import { isClaudeFixedSamplingModel, isGemini3Model, isSupportTemperatureModel } from '@shared/utils/model'

const logger = loggerService.withContext('ConversationParametersPopover')

const PARAMS_POPOVER_CLASS =
  'w-80 max-w-[calc(100vw-2rem)] max-h-[min(32rem,var(--radix-popover-content-available-height))] overflow-y-auto overscroll-contain p-3 text-xs'

const PARAMS_TRIGGER_CLASS =
  'relative h-7 w-7 shrink-0 rounded-md text-muted-foreground hover:text-foreground focus-visible:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground'

const PROMPT_PREVIEW_MAX_LENGTH = 120

export interface ConversationParametersPopoverProps {
  topicId: string
  topicSettings?: TopicSettings
  assistant?: Assistant
  model?: Model
  side?: ComponentProps<typeof PopoverContent>['side']
  align?: ComponentProps<typeof PopoverContent>['align']
  onUpdateTopicSettings: (settings: TopicSettings | null) => Promise<void> | void
}

function buildWithoutTemperature(settings: TopicSettings | undefined): TopicSettings | null {
  if (!settings) return null
  const { enableTemperature: _enableTemp, temperature: _temp, ...rest } = settings
  return normalizeTopicSettings(rest) ?? null
}

function buildWithoutStreamOutput(settings: TopicSettings | undefined): TopicSettings | null {
  if (!settings) return null
  const { streamOutput: _stream, ...rest } = settings
  return normalizeTopicSettings(rest) ?? null
}

function buildWithoutPrompt(settings: TopicSettings | undefined): TopicSettings | null {
  if (!settings) return null
  const { prompt: _prompt, ...rest } = settings
  return normalizeTopicSettings(rest) ?? null
}

export function ConversationParametersPopover(props: ConversationParametersPopoverProps) {
  return <ConversationParametersPopoverInner key={props.topicId} {...props} />
}

function ConversationParametersPopoverInner({
  topicId,
  topicSettings,
  assistant,
  model,
  side = 'top',
  align = 'end',
  onUpdateTopicSettings
}: ConversationParametersPopoverProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)

  const propSettingsRef = useRef(topicSettings)
  propSettingsRef.current = topicSettings
  const latestSettingsRef = useRef<TopicSettings | undefined>(topicSettings)
  const pendingCommitCountRef = useRef(0)
  const commitQueueRef = useRef<Promise<void>>(Promise.resolve())
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const [optimisticSettings, setOptimisticSettings] = useState<{ value: TopicSettings | undefined } | null>(null)
  useEffect(() => {
    if (pendingCommitCountRef.current === 0) {
      latestSettingsRef.current = topicSettings
      setOptimisticSettings(null)
    }
  }, [topicSettings])

  const effectiveSettings = optimisticSettings ? optimisticSettings.value : topicSettings

  const inheritedEnableTemp = assistant?.settings.enableTemperature ?? DEFAULT_ASSISTANT_SETTINGS.enableTemperature
  const inheritedTemp = assistant?.settings.temperature ?? DEFAULT_ASSISTANT_SETTINGS.temperature
  const inheritedStream = assistant?.settings.streamOutput ?? DEFAULT_ASSISTANT_SETTINGS.streamOutput
  const inheritedPrompt = assistant?.prompt ?? ''

  const isTempOverridden = effectiveSettings?.enableTemperature !== undefined
  const effectiveEnableTemp = effectiveSettings?.enableTemperature ?? inheritedEnableTemp
  const effectiveTemp = effectiveSettings?.temperature ?? inheritedTemp

  const isStreamOverridden = effectiveSettings?.streamOutput !== undefined
  const effectiveStream = effectiveSettings?.streamOutput ?? inheritedStream

  const isPromptOverridden = effectiveSettings?.prompt !== undefined
  const isPromptExplicitlyCleared = effectiveSettings?.prompt === ''
  const hasOverrides = hasTopicSettingsOverrides(effectiveSettings)

  const temperatureSupported =
    !model || (isSupportTemperatureModel(model) && !isGemini3Model(model) && !isClaudeFixedSamplingModel(model))

  // Local draft overrides stay null until the user drags/types, so persisted prop updates show immediately.
  const [pendingSliderValue, setPendingSliderValue] = useState<number | null>(null)
  const [promptDraft, setPromptDraft] = useState<string | null>(null)
  const sliderValue = pendingSliderValue ?? effectiveTemp
  const isPromptDirty = promptDraft !== null && promptDraft !== (effectiveSettings?.prompt ?? '')
  const promptInputValue = promptDraft ?? effectiveSettings?.prompt ?? ''

  const topicIdRef = useRef(topicId)
  topicIdRef.current = topicId

  const promptQuery = useMemo<ListPromptsQueryParams>(
    () =>
      assistant?.id
        ? { targetType: 'assistant', targetId: assistant.id, includeGlobal: true }
        : { visibility: 'global' },
    [assistant?.id]
  )
  const {
    data: promptsRaw,
    isLoading: isPromptsLoading,
    refetch: refetchPrompts
  } = useQuery('/prompts', {
    enabled: open,
    query: promptQuery,
    swrOptions: { keepPreviousData: false }
  })
  useDataChange('/prompts', () => {
    if (open) void refetchPrompts()
  })
  const prompts = promptsRaw ?? []

  const commitSettings = useCallback(
    (
      updater: (current: TopicSettings | undefined) => TopicSettings | null,
      options?: {
        expectedTopicId?: string
        onSuccess?: () => void
        onSettled?: () => void
      }
    ): Promise<void> => {
      const expectedTopicId = options?.expectedTopicId ?? topicIdRef.current
      if (topicIdRef.current !== expectedTopicId) return Promise.resolve()

      const rawNext = updater(latestSettingsRef.current)
      const normalized = rawNext === null ? null : (normalizeTopicSettings(rawNext) ?? null)
      const nextOptimistic = normalized ?? undefined

      latestSettingsRef.current = nextOptimistic
      setOptimisticSettings({ value: nextOptimistic })

      const wasIdle = pendingCommitCountRef.current === 0
      pendingCommitCountRef.current += 1

      const runWrite = async () => {
        try {
          if (topicIdRef.current !== expectedTopicId) return
          await onUpdateTopicSettings(normalized)
          if (mountedRef.current && topicIdRef.current === expectedTopicId) {
            options?.onSuccess?.()
          }
        } catch (error) {
          logger.error('Failed to update conversation parameters', error as Error)
          toast.error(t('chat.conversation_params.update_failed'))
          if (mountedRef.current && topicIdRef.current === expectedTopicId && pendingCommitCountRef.current === 1) {
            latestSettingsRef.current = propSettingsRef.current
            setOptimisticSettings(null)
          }
        } finally {
          pendingCommitCountRef.current = Math.max(0, pendingCommitCountRef.current - 1)
          if (mountedRef.current && topicIdRef.current === expectedTopicId) {
            options?.onSettled?.()
          }
        }
      }

      const task = wasIdle ? runWrite() : commitQueueRef.current.then(runWrite)
      commitQueueRef.current = task.catch(() => {})
      return task
    },
    [onUpdateTopicSettings, t]
  )

  const commitPromptDraft = useCallback(
    async (draft: string, expectedTopicId: string) => {
      if (topicIdRef.current !== expectedTopicId) return
      const currentPrompt = latestSettingsRef.current?.prompt
      if ((currentPrompt === undefined && draft === '') || draft === currentPrompt) {
        setPromptDraft((prev) => (prev === draft ? null : prev))
        return
      }
      await commitSettings((current) => ({ ...current, prompt: draft }), {
        expectedTopicId,
        onSuccess: () => setPromptDraft((prev) => (prev === draft ? null : prev))
      })
    },
    [commitSettings]
  )

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen && promptDraft !== null) {
        void commitPromptDraft(promptDraft, topicId)
      }
      setOpen(nextOpen)
    },
    [commitPromptDraft, promptDraft, topicId]
  )

  const handleResetAll = useCallback(() => {
    setPromptDraft(null)
    setPendingSliderValue(null)
    void commitSettings(() => null)
  }, [commitSettings])

  const handleResetTemperature = useCallback(() => {
    setPendingSliderValue(null)
    void commitSettings((current) => buildWithoutTemperature(current))
  }, [commitSettings])

  const handleToggleTemperature = useCallback(
    (checked: boolean) => {
      setPendingSliderValue(null)
      void commitSettings((current) => ({
        ...current,
        enableTemperature: checked,
        temperature: pendingSliderValue ?? current?.temperature ?? inheritedTemp
      }))
    },
    [commitSettings, inheritedTemp, pendingSliderValue]
  )

  const handleCommitTemperature = useCallback(
    ([value]: number[]) => {
      void commitSettings((current) => ({ ...current, enableTemperature: true, temperature: value }), {
        onSettled: () => setPendingSliderValue((prev) => (prev === value ? null : prev))
      })
    },
    [commitSettings]
  )

  const handleResetStream = useCallback(() => {
    void commitSettings((current) => buildWithoutStreamOutput(current))
  }, [commitSettings])

  const handleToggleStream = useCallback(
    (checked: boolean) => {
      void commitSettings((current) => ({ ...current, streamOutput: checked }))
    },
    [commitSettings]
  )

  const handleResetPrompt = useCallback(() => {
    setPromptDraft(null)
    void commitSettings((current) => buildWithoutPrompt(current))
  }, [commitSettings])

  const handleClearPrompt = useCallback(() => {
    setPromptDraft(null)
    void commitSettings((current) => ({ ...current, prompt: '' }))
  }, [commitSettings])

  const handleSelectPreset = useCallback(
    (content: string) => {
      setPromptDraft(null)
      void commitSettings((current) => ({ ...current, prompt: content }))
    },
    [commitSettings]
  )

  const handlePromptBlur = useCallback(() => {
    if (promptDraft === null) return
    void commitPromptDraft(promptDraft, topicId)
  }, [commitPromptDraft, promptDraft, topicId])

  const handleApplyPrompt = useCallback(() => {
    if (promptDraft === null) return
    void commitPromptDraft(promptDraft, topicId)
  }, [commitPromptDraft, promptDraft, topicId])

  const handleEditAssistant = useCallback(() => {
    if (!assistant?.id) return
    handleOpenChange(false)
    openResourceEditDialog({ kind: 'assistant', id: assistant.id })
  }, [assistant?.id, handleOpenChange])

  const keepFocusOutOfBlurCommit = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
  }, [])

  const tooltipText = useMemo(() => {
    if (!hasOverrides) return t('chat.conversation_params.title')
    const parts: string[] = []
    if (isTempOverridden) {
      parts.push(
        effectiveEnableTemp
          ? `${t('chat.conversation_params.temperature')}: ${effectiveTemp.toFixed(1)}`
          : `${t('chat.conversation_params.temperature')}: ${t('chat.conversation_params.model_default')}`
      )
    }
    if (isPromptOverridden) {
      parts.push(
        isPromptExplicitlyCleared
          ? `${t('chat.conversation_params.prompt')}: ${t('chat.conversation_params.prompt_cleared_label')}`
          : t('chat.conversation_params.prompt')
      )
    }
    if (isStreamOverridden) {
      parts.push(
        `${t('chat.conversation_params.stream_output')}: ${effectiveStream ? t('chat.conversation_params.on') : t('chat.conversation_params.off')}`
      )
    }
    return `${t('chat.conversation_params.title')} (${parts.join(', ')})`
  }, [
    effectiveEnableTemp,
    effectiveStream,
    effectiveTemp,
    hasOverrides,
    isPromptExplicitlyCleared,
    isPromptOverridden,
    isStreamOverridden,
    isTempOverridden,
    t
  ])

  const inheritedTempLabel = inheritedEnableTemp
    ? t('chat.conversation_params.inherited_value', { value: inheritedTemp.toFixed(1) })
    : t('chat.conversation_params.inherited_value', { value: t('chat.conversation_params.model_default') })

  const promptPlaceholder = isPromptExplicitlyCleared
    ? t('chat.conversation_params.prompt_cleared_placeholder')
    : inheritedPrompt
      ? inheritedPrompt.length > PROMPT_PREVIEW_MAX_LENGTH
        ? `${inheritedPrompt.slice(0, PROMPT_PREVIEW_MAX_LENGTH)}…`
        : inheritedPrompt
      : t('chat.conversation_params.prompt_placeholder')

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <NormalTooltip side="top" content={open ? undefined : tooltipText}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-conversation-params-trigger=""
            data-has-overrides={hasOverrides ? 'true' : 'false'}
            aria-label={t('chat.conversation_params.title')}
            className={cn(PARAMS_TRIGGER_CLASS, hasOverrides && 'bg-accent text-foreground')}>
            <SlidersHorizontal size={15} aria-hidden />
            {hasOverrides ? (
              <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-primary" />
            ) : null}
          </Button>
        </PopoverTrigger>
      </NormalTooltip>
      {open ? (
        <PopoverContent side={side} align={align} className={PARAMS_POPOVER_CLASS} data-conversation-params-popover="">
          <div className="flex items-center justify-between gap-2 pb-2">
            <h3 className="font-medium text-foreground text-sm">{t('chat.conversation_params.title')}</h3>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!hasOverrides}
              onMouseDown={keepFocusOutOfBlurCommit}
              onClick={handleResetAll}
              className="h-6 gap-1 px-1.5 text-muted-foreground text-xs hover:text-foreground">
              <RotateCcw size={12} aria-hidden />
              {t('chat.conversation_params.reset_all')}
            </Button>
          </div>

          <Divider className="my-1" />

          {/* Temperature */}
          <section className="space-y-2 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="font-medium text-foreground text-xs">
                    {t('chat.conversation_params.temperature')}
                  </span>
                  <span className="text-muted-foreground text-[11px]">
                    {isTempOverridden ? t('chat.conversation_params.overridden') : inheritedTempLabel}
                  </span>
                </div>
                {effectiveEnableTemp && temperatureSupported ? (
                  <div className="text-muted-foreground text-[11px]">{sliderValue.toFixed(1)}</div>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {isTempOverridden ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={t('chat.conversation_params.reset_temperature')}
                    onClick={handleResetTemperature}
                    className="h-6 w-6 text-muted-foreground hover:text-foreground">
                    <RotateCcw size={12} aria-hidden />
                  </Button>
                ) : null}
                <Switch
                  size="sm"
                  aria-label={t('chat.conversation_params.temperature')}
                  checked={effectiveEnableTemp}
                  disabled={!temperatureSupported}
                  onCheckedChange={handleToggleTemperature}
                />
              </div>
            </div>

            {!temperatureSupported ? (
              <p className="text-muted-foreground text-[11px]">
                {t('chat.conversation_params.temperature_unsupported')}
              </p>
            ) : effectiveEnableTemp ? (
              <div className="px-0.5 pt-1">
                <Slider
                  min={0}
                  max={2}
                  step={0.1}
                  value={[sliderValue]}
                  marks={[
                    { value: 0, label: t('library.config.basic.precise') },
                    { value: 1, label: '1' },
                    { value: 2, label: t('library.config.basic.creative') }
                  ]}
                  onValueChange={([value]) => setPendingSliderValue(value)}
                  onValueCommit={handleCommitTemperature}
                />
              </div>
            ) : null}
          </section>

          <Divider className="my-1" />

          {/* Stream Output */}
          <section className="py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="font-medium text-foreground text-xs">
                    {t('chat.conversation_params.stream_output')}
                  </span>
                  <span className="text-muted-foreground text-[11px]">
                    {isStreamOverridden
                      ? t('chat.conversation_params.overridden')
                      : t('chat.conversation_params.inherited_value', {
                          value: inheritedStream ? t('chat.conversation_params.on') : t('chat.conversation_params.off')
                        })}
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {isStreamOverridden ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={t('chat.conversation_params.reset_stream_output')}
                    onClick={handleResetStream}
                    className="h-6 w-6 text-muted-foreground hover:text-foreground">
                    <RotateCcw size={12} aria-hidden />
                  </Button>
                ) : null}
                <Switch
                  size="sm"
                  aria-label={t('chat.conversation_params.stream_output')}
                  checked={effectiveStream}
                  onCheckedChange={handleToggleStream}
                />
              </div>
            </div>
          </section>

          <Divider className="my-1" />

          {/* System Prompt & Presets */}
          <section className="space-y-2 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="font-medium text-foreground text-xs">{t('chat.conversation_params.prompt')}</span>
                <span className="truncate text-muted-foreground text-[11px]">
                  {isPromptExplicitlyCleared
                    ? t('chat.conversation_params.prompt_cleared_label')
                    : isPromptOverridden
                      ? t('chat.conversation_params.overridden')
                      : t('chat.conversation_params.inherited')}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {!isPromptExplicitlyCleared &&
                (inheritedPrompt.length > 0 || promptInputValue.length > 0 || isPromptOverridden) ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={t('chat.conversation_params.clear_prompt')}
                    title={t('chat.conversation_params.clear_prompt')}
                    onMouseDown={keepFocusOutOfBlurCommit}
                    onClick={handleClearPrompt}
                    className="h-6 w-6 text-muted-foreground hover:text-foreground">
                    <X size={12} aria-hidden />
                  </Button>
                ) : null}
                {isPromptOverridden ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={t('chat.conversation_params.reset_prompt')}
                    title={t('chat.conversation_params.reset_prompt')}
                    onMouseDown={keepFocusOutOfBlurCommit}
                    onClick={handleResetPrompt}
                    className="h-6 w-6 text-muted-foreground hover:text-foreground">
                    <RotateCcw size={12} aria-hidden />
                  </Button>
                ) : null}
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onMouseDown={keepFocusOutOfBlurCommit}
                    className="h-7 gap-1.5 px-2 text-xs">
                    <Sparkles size={12} aria-hidden />
                    <span>{t('chat.conversation_params.import_preset')}</span>
                    <ChevronDown size={12} aria-hidden className="text-muted-foreground" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-60 w-64 overflow-y-auto">
                  {isPromptsLoading && prompts.length === 0 ? (
                    <DropdownMenuItem disabled>{t('common.loading')}</DropdownMenuItem>
                  ) : prompts.length === 0 ? (
                    <DropdownMenuItem disabled>{t('chat.conversation_params.presets_empty')}</DropdownMenuItem>
                  ) : (
                    prompts.map((preset) => (
                      <DropdownMenuItem
                        key={preset.id}
                        onSelect={() => handleSelectPreset(preset.content)}
                        className="flex flex-col items-start gap-0.5">
                        <span className="w-full truncate font-medium text-xs">{preset.title}</span>
                        <span className="w-full truncate text-muted-foreground text-[11px]">{preset.content}</span>
                      </DropdownMenuItem>
                    ))
                  )}
                </DropdownMenuContent>
              </DropdownMenu>

              {isPromptDirty ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onMouseDown={keepFocusOutOfBlurCommit}
                  onClick={handleApplyPrompt}
                  className="h-7 px-2 text-xs">
                  {t('chat.conversation_params.apply')}
                </Button>
              ) : null}
            </div>

            <Textarea.Input
              rows={4}
              aria-label={t('chat.conversation_params.prompt')}
              value={isPromptOverridden || isPromptDirty ? promptInputValue : ''}
              placeholder={promptPlaceholder}
              onChange={(e) => setPromptDraft(e.target.value)}
              onBlur={handlePromptBlur}
              className="min-h-20 resize-y text-xs"
            />
          </section>

          <Divider className="my-1" />

          <div className="flex items-center justify-between gap-2 pt-2">
            <p className="min-w-0 text-muted-foreground text-[11px]">{t('chat.conversation_params.scope_hint')}</p>
            {assistant?.id ? (
              <Button
                type="button"
                variant="link"
                size="sm"
                onClick={handleEditAssistant}
                className="h-auto shrink-0 px-0 py-0 text-[11px]">
                {t('chat.conversation_params.edit_assistant')}
              </Button>
            ) : null}
          </div>
        </PopoverContent>
      ) : null}
    </Popover>
  )
}
