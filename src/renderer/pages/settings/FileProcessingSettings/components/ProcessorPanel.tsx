import { List, RotateCcw, SquareCheckBig } from 'lucide-react'
import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  type ComboboxOption,
  HelpTooltip,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { preferenceService } from '@data/PreferenceService'
import { loggerService } from '@logger'
import { FileProcessorIcon } from '@renderer/components/icons/FileProcessorIcon'
import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import {
  SettingDivider,
  SettingGroup,
  SettingHelpLink,
  SettingRow,
  SettingRowTitle
} from '@renderer/components/SettingsPrimitives'
import { useLanguages } from '@renderer/hooks/translate'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsFlatFieldClassName,
  settingsFlatGroupClassName,
  settingsSelectContentClassName
} from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import { formatApiKeys, joinApiKeyString, splitApiKeyString, validateApiHost } from '@renderer/utils/api'
import { cn } from '@renderer/utils/style'
import { isCredentialPlaceholder } from '@renderer/utils/vaultCredentials'
import type { FileProcessorFeature, FileProcessorId } from '@shared/data/preference/preferenceTypes'
import {
  FILE_PROCESSOR_LOCAL_MODEL,
  MINICPM_DEFAULT_MODEL,
  type DocumentToMarkdownCapability
} from '@shared/data/presets/fileProcessing'

import {
  type FileProcessingMenuEntry,
  getProcessorApiKeyWebsite,
  getProcessorDescriptionKey,
  getProcessorNameKey,
  getTesseractLanguageCode,
  shouldShowLanguageOptions,
  supportsApiSettings,
  supportsLanguageConfig
} from '../utils/fileProcessingMeta'
import { FileProcessingApiKeyListPopup } from './FileProcessingApiKeyList'
import { LocalModelRequirement } from './LocalModelRequirement'
import { PaddleOcrDeploymentInfo } from './PaddleOcrDeploymentInfo'
import { PaddleOcrModelSettings } from './PaddleOcrModelSettings'
import { TesseractLanguagePacks } from './TesseractLanguagePacks'

const logger = loggerService.withContext('ProcessorPanel')

type ProcessorPanelProps = {
  entry: FileProcessingMenuEntry
  entries: FileProcessingMenuEntry[]
  selectionDisabled?: boolean
  onSelectEntry: (entry: FileProcessingMenuEntry) => void
  onSetApiKeys: (processorId: FileProcessorId, apiKeys: string[]) => Promise<void>
  onSetCapabilityField: (
    processorId: FileProcessorId,
    feature: FileProcessorFeature,
    field: 'apiHost' | 'modelId' | 'formulaLevel' | 'mergeCrossPageForms',
    value: string | number | boolean
  ) => Promise<void>
  onSetDefaultProcessor: (feature: FileProcessorFeature, processorId: FileProcessorId) => Promise<void>
  onSetLanguageOptions: (
    processorId: Extract<FileProcessorId, 'system' | 'tesseract'>,
    langs: string[]
  ) => Promise<void>
  /** Whether the active processor carries user-set recognition options that can be reset. */
  optionsResettable: boolean
  onResetOptions: (processorId: FileProcessorId) => Promise<void>
}

export function ProcessorPanel({
  entry,
  entries,
  selectionDisabled = false,
  onSelectEntry,
  onSetApiKeys,
  onSetCapabilityField,
  onSetDefaultProcessor,
  onSetLanguageOptions,
  optionsResettable,
  onResetOptions
}: ProcessorPanelProps) {
  const { t } = useTranslation()
  const { languages } = useLanguages()
  const processor = entry.processor
  const doc2xCapability: DocumentToMarkdownCapability | undefined =
    processor.id === 'doc2x' && entry.feature === 'document_to_markdown'
      ? (entry.capability as DocumentToMarkdownCapability)
      : undefined
  const processorName = t(getProcessorNameKey(processor.id))
  const apiKeyWebsite = getProcessorApiKeyWebsite(processor.id)
  const featureTitleKey =
    entry.feature === 'image_to_text'
      ? 'settings.tool.file_processing.features.image_to_text.title'
      : 'settings.tool.file_processing.features.document_to_markdown.title'
  const featureTitle = t(featureTitleKey)
  const showApiSettings = supportsApiSettings(processor)
  const showLanguageOptions = shouldShowLanguageOptions(processor.id)
  const requiredLocalModel = FILE_PROCESSOR_LOCAL_MODEL[processor.id]
  const advancedDoc2x = doc2xCapability?.modelId === 'v3-2026'

  const [apiKeysDraft, setApiKeysDraft] = useState<string>()
  const apiKeysInput = apiKeysDraft ?? joinApiKeyString(processor.apiKeys ?? [])
  const savingKeys = useRef<Promise<boolean> | undefined>(undefined)
  const [apiHostInput, setApiHostInput] = useState(entry.capability.apiHost ?? '')
  const [savedApiHost, setSavedApiHost] = useState(entry.capability.apiHost ?? '')
  const [modelIdInput, setModelIdInput] = useState(entry.capability.modelId ?? '')
  const [savedModelId, setSavedModelId] = useState(entry.capability.modelId ?? '')
  const [inputEntryKey, setInputEntryKey] = useState(entry.key)
  const pendingDefaultKeyRef = useRef<string | null>(null)

  if (inputEntryKey !== entry.key) {
    setInputEntryKey(entry.key)
    setApiKeysDraft(undefined)
    setApiHostInput(entry.capability.apiHost ?? '')
    setModelIdInput(entry.capability.modelId ?? '')
  }

  // A reset clears the stored host without changing the selected processor, so the
  // field follows the stored value instead of holding a draft the user never typed.
  if (savedApiHost !== (entry.capability.apiHost ?? '')) {
    setSavedApiHost(entry.capability.apiHost ?? '')
    setApiHostInput(entry.capability.apiHost ?? '')
  }

  // Same for the model id: a reset keeps the selected processor, so an untouched
  // draft would otherwise put the cleared override back on the next blur. A draft
  // the user actually typed is left alone.
  if (savedModelId !== (entry.capability.modelId ?? '')) {
    const nextModelId = entry.capability.modelId ?? ''
    setSavedModelId(nextModelId)
    setModelIdInput((current) => (current === savedModelId ? nextModelId : current))
  }

  const languageOptions = useMemo(() => {
    if (!languages) {
      return []
    }

    if (processor.id === 'tesseract') {
      return languages
        .map((language) => {
          const tesseractCode = getTesseractLanguageCode(language.langCode)

          if (!tesseractCode) {
            return null
          }

          return {
            value: tesseractCode,
            label: language.value
          }
        })
        .filter((option): option is ComboboxOption => Boolean(option))
    }

    return languages.map((language) => ({
      value: language.langCode,
      label: `${language.emoji} ${language.value}`
    }))
  }, [languages, processor.id])

  const selectedLanguages = processor.options?.langs ?? []

  const persist = useCallback(
    async (action: () => Promise<void>, actionName: string) => {
      try {
        await action()
        return true
      } catch (error) {
        logger.error(`Failed to ${actionName}`, error as Error)
        toast.error(t('settings.tool.file_processing.errors.save_failed'))
        return false
      }
    },
    [t]
  )

  const handleApiKeysBlur = useCallback(async () => {
    if (savingKeys.current) return savingKeys.current
    if (!apiKeysDraft?.trim()) {
      setApiKeysDraft(undefined)
      return true
    }
    const keys = splitApiKeyString(formatApiKeys(apiKeysDraft))
    savingKeys.current = persist(() => onSetApiKeys(processor.id, keys), 'save API keys')
    const saved = await savingKeys.current
    savingKeys.current = undefined
    if (saved) setApiKeysDraft(undefined)
    return saved
  }, [apiKeysDraft, onSetApiKeys, persist, processor.id])

  const openApiKeyList = useCallback(async () => {
    if (!(await handleApiKeysBlur())) return
    await FileProcessingApiKeyListPopup.show({
      processorId: processor.id,
      apiKeys:
        preferenceService.getCachedValue('feature.file_processing.overrides')?.[processor.id]?.apiKeys ??
        processor.apiKeys ??
        [],
      onSetApiKeys,
      title: processorName + ' ' + t('settings.provider.api.key.list.title')
    })
  }, [handleApiKeysBlur, onSetApiKeys, processor.apiKeys, processor.id, processorName, t])

  const handleApiHostBlur = useCallback(async () => {
    const trimmedApiHost = apiHostInput.trim()
    setApiHostInput(trimmedApiHost)
    if (!validateApiHost(trimmedApiHost)) {
      toast.warning(t('settings.tool.file_processing.errors.invalid_api_host'))
      return
    }
    // Leaving an untouched field must not turn the effective preset URL into an explicit override.
    if (trimmedApiHost === (entry.capability.apiHost ?? '')) return
    await persist(() => onSetCapabilityField(processor.id, entry.feature, 'apiHost', trimmedApiHost), 'save API host')
  }, [apiHostInput, entry.capability.apiHost, entry.feature, onSetCapabilityField, persist, processor.id, t])

  const setModelIdInputAndPersist = useCallback(
    async (value: string) => {
      setModelIdInput(value)
      // An unchanged field must not write the override back, e.g. after a reset cleared it.
      if (value === (entry.capability.modelId ?? '')) return
      await persist(() => onSetCapabilityField(processor.id, entry.feature, 'modelId', value), 'save model id')
    },
    [entry.capability.modelId, entry.feature, onSetCapabilityField, persist, processor.id]
  )

  const setDoc2xOptionAndPersist = useCallback(
    async (field: 'modelId' | 'formulaLevel' | 'mergeCrossPageForms', value: string | number | boolean) => {
      await persist(() => onSetCapabilityField(processor.id, entry.feature, field, value), `save Doc2X ${field}`)
    },
    [entry.feature, onSetCapabilityField, persist, processor.id]
  )

  const commitPendingDefault = useCallback(
    async (selectedEntry: FileProcessingMenuEntry) => {
      if (pendingDefaultKeyRef.current !== selectedEntry.key) {
        return
      }

      const saved = await persist(
        () => onSetDefaultProcessor(selectedEntry.feature, selectedEntry.processor.id),
        'set default processor'
      )
      if (saved && pendingDefaultKeyRef.current === selectedEntry.key) {
        pendingDefaultKeyRef.current = null
      }
    },
    [onSetDefaultProcessor, persist]
  )

  const handleProcessorChange = useCallback(
    (processorId: string) => {
      const selectedEntry = entries.find((item) => item.processor.id === processorId)

      if (!selectedEntry || selectedEntry.key === entry.key) {
        return
      }

      const selectedModel = FILE_PROCESSOR_LOCAL_MODEL[selectedEntry.processor.id]
      pendingDefaultKeyRef.current = selectedModel ? selectedEntry.key : null
      onSelectEntry(selectedEntry)

      if (selectedModel) {
        return
      }

      void persist(
        () => onSetDefaultProcessor(selectedEntry.feature, selectedEntry.processor.id),
        'set default processor'
      ).then((saved) => {
        if (!saved) {
          onSelectEntry(entry)
        }
      })
    },
    [entries, entry, onSelectEntry, onSetDefaultProcessor, persist]
  )

  const handleLanguagesChange = useCallback(
    async (value: string | string[]) => {
      const processorId = processor.id

      if (!supportsLanguageConfig(processorId)) {
        return
      }

      const langs = Array.isArray(value) ? value : []
      await persist(() => onSetLanguageOptions(processorId, langs), 'save language options')
    },
    [onSetLanguageOptions, persist, processor.id]
  )

  const handleResetOptions = useMemo(
    () => () => {
      const processorId = processor.id
      void ConfirmActionPopup.show({
        title: t('settings.tool.file_processing.reset_options'),
        content: t('settings.tool.file_processing.reset_options_confirm'),
        okText: t('common.reset'),
        cancelText: t('common.cancel'),
        danger: true,
        action: async () => {
          await onResetOptions(processorId)
        }
      })
    },
    [onResetOptions, processor.id, t]
  )

  return (
    <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-6')}>
      <SettingRow>
        <SettingRowTitle>{t('settings.tool.file_processing.default_engine')}</SettingRowTitle>
        <div className="ml-auto flex items-center gap-1.5">
          <Select value={processor.id} disabled={selectionDisabled} onValueChange={handleProcessorChange}>
            <SelectTrigger
              size="sm"
              className={cn(
                entry.feature === 'document_to_markdown'
                  ? settingsControlClasses.inlineText
                  : settingsFlatFieldClassName
              )}
              aria-label={featureTitle}>
              <SelectValue placeholder={t('common.select')} />
            </SelectTrigger>
            <SelectContent align="end" className={settingsSelectContentClassName}>
              {entries.map((item) => (
                <SelectItem key={item.key} value={item.processor.id}>
                  <div className="flex items-center gap-2">
                    <FileProcessorIcon processorId={item.processor.id} />
                    <span>{t(getProcessorNameKey(item.processor.id))}</span>
                  </div>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {optionsResettable ? (
            <Tooltip content={t('settings.tool.file_processing.reset_options')} delay={500}>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                className="size-8 shrink-0 text-muted-foreground shadow-none hover:text-foreground"
                aria-label={t('settings.tool.file_processing.reset_options')}
                onClick={handleResetOptions}>
                <RotateCcw size={14} />
              </Button>
            </Tooltip>
          ) : null}
        </div>
      </SettingRow>
      <SettingDivider className={settingsFlatDividerClassName} />

      {showApiSettings ? (
        <>
          <SettingRow>
            <SettingRowTitle>
              {t('settings.tool.file_processing.fields.api_key')}
              <HelpTooltip content={t('settings.tool.file_processing.fields.api_keys_placeholder')} />
              {apiKeyWebsite ? (
                <SettingHelpLink className="text-xs leading-5" target="_blank" href={apiKeyWebsite}>
                  {t('settings.provider.get_api_key')}
                </SettingHelpLink>
              ) : null}
            </SettingRowTitle>
            <div className={cn(settingsControlClasses.inlineText, 'ml-auto flex items-center gap-2')}>
              <Input
                type="password"
                aria-label={t('settings.tool.file_processing.fields.api_key')}
                value={isCredentialPlaceholder(apiKeysInput) ? '' : apiKeysInput}
                onChange={(event) => setApiKeysDraft(event.target.value)}
                onBlur={() => void handleApiKeysBlur()}
                placeholder={
                  isCredentialPlaceholder(apiKeysInput)
                    ? apiKeysInput
                    : t('settings.tool.file_processing.fields.api_key')
                }
                spellCheck={false}
                className="h-8 flex-1 text-left"
              />
              <Tooltip content={t('settings.provider.api.key.list.open')} delay={500}>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  className="size-8 shrink-0 text-muted-foreground shadow-none hover:text-foreground"
                  aria-label={t('settings.provider.api.key.list.open')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void openApiKeyList()}>
                  <List className="size-3.5" />
                </Button>
              </Tooltip>
            </div>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          {entry.capability.apiHost !== undefined ? (
            <>
              <SettingRow>
                <SettingRowTitle>{t('settings.tool.file_processing.fields.api_base_url')}</SettingRowTitle>
                <Input
                  aria-label={t('settings.tool.file_processing.fields.api_base_url')}
                  className={cn(settingsControlClasses.inlineText, 'ml-auto h-8 text-left')}
                  value={apiHostInput}
                  onChange={(event) => setApiHostInput(event.target.value)}
                  onBlur={() => void handleApiHostBlur()}
                  placeholder={t('settings.provider.api_host')}
                />
              </SettingRow>
              <SettingDivider className={settingsFlatDividerClassName} />
            </>
          ) : null}
        </>
      ) : null}

      {processor.id === 'minicpm' ? (
        <>
          <SettingRow>
            <SettingRowTitle>{t('models.detail.model_id')}</SettingRowTitle>
            <Input
              aria-label={t('models.detail.model_id')}
              className={cn(settingsControlClasses.inlineText, 'ml-auto h-8 text-left')}
              value={modelIdInput}
              onChange={(event) => setModelIdInput(event.target.value)}
              onBlur={() => {
                const nextModelId = modelIdInput.trim() || MINICPM_DEFAULT_MODEL
                // Normalize the visible draft before the equality guard: a whitespace-only edit can
                // equal the saved model once trimmed, and leaving the stale text on screen would
                // report a model the processor no longer uses after a reset.
                if (modelIdInput !== nextModelId) setModelIdInput(nextModelId)
                // The placeholder already shows the default, so an untouched field is not an edit.
                if (nextModelId === (entry.capability.modelId ?? MINICPM_DEFAULT_MODEL)) return
                void setModelIdInputAndPersist(nextModelId)
              }}
              placeholder={MINICPM_DEFAULT_MODEL}
              spellCheck={false}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
        </>
      ) : null}

      {processor.id === 'paddleocr' && entry.capability.modelId !== undefined ? (
        <PaddleOcrModelSettings
          feature={entry.capability.feature}
          value={modelIdInput}
          onChange={(value) => void setModelIdInputAndPersist(value)}
        />
      ) : null}

      {doc2xCapability ? (
        <>
          <SettingRow>
            <SettingRowTitle>{t('settings.tool.file_processing.processors.doc2x.fields.model')}</SettingRowTitle>
            <Select
              value={doc2xCapability.modelId || 'v2'}
              onValueChange={(value) => void setDoc2xOptionAndPersist('modelId', value)}>
              <SelectTrigger
                size="sm"
                className={cn(settingsControlClasses.compact, 'ml-auto')}
                aria-label={t('settings.tool.file_processing.processors.doc2x.fields.model')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end" className={settingsSelectContentClassName}>
                <SelectItem value="v2">v2</SelectItem>
                <SelectItem value="v3-2026">v3-2026</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow>
            <SettingRowTitle className={cn(!advancedDoc2x && 'text-foreground-tertiary')}>
              {t('settings.tool.file_processing.processors.doc2x.fields.formula_level')}
            </SettingRowTitle>
            <Select
              value={String(doc2xCapability.formulaLevel ?? 0)}
              disabled={!advancedDoc2x}
              onValueChange={(value) => void setDoc2xOptionAndPersist('formulaLevel', Number(value))}>
              <SelectTrigger
                size="sm"
                className={cn(settingsControlClasses.compact, 'ml-auto')}
                aria-label={t('settings.tool.file_processing.processors.doc2x.fields.formula_level')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end" className={settingsSelectContentClassName}>
                {[0, 1, 2].map((level) => (
                  <SelectItem key={level} value={String(level)}>
                    {level}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow className="flex-nowrap">
            <SettingRowTitle
              id="doc2x-merge-cross-page-forms"
              className={cn(!advancedDoc2x && 'text-foreground-tertiary')}>
              {t('settings.tool.file_processing.processors.doc2x.fields.merge_cross_page_forms')}
            </SettingRowTitle>
            <Switch
              checked={doc2xCapability.mergeCrossPageForms ?? false}
              disabled={!advancedDoc2x}
              aria-labelledby="doc2x-merge-cross-page-forms"
              onCheckedChange={(checked) => void setDoc2xOptionAndPersist('mergeCrossPageForms', checked)}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
        </>
      ) : null}

      {processor.id === 'paddleocr' ? <PaddleOcrDeploymentInfo /> : null}

      {requiredLocalModel === 'embedding' || requiredLocalModel === 'ocr' ? (
        <LocalModelRequirement
          task={requiredLocalModel}
          description={t(getProcessorDescriptionKey(processor.id))}
          onReady={() => commitPendingDefault(entry)}
        />
      ) : null}

      {processor.id === 'system' ? (
        <>
          <SettingRow>
            <SettingRowTitle className="text-success">
              <SquareCheckBig className="size-3.5 shrink-0" aria-hidden />
              <span>{t('settings.tool.file_processing.processors.system.status.available')}</span>
              <HelpTooltip content={t('settings.tool.file_processing.processors.system.status.no_configuration')} />
            </SettingRowTitle>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
        </>
      ) : null}

      {showLanguageOptions ? (
        <TesseractLanguagePacks
          options={languageOptions}
          selectedLanguages={selectedLanguages}
          onChange={(value) => void handleLanguagesChange(value)}
        />
      ) : null}
    </SettingGroup>
  )
}
