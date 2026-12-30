import { List, SquareCheckBig } from 'lucide-react'
import { type Dispatch, type SetStateAction, useLayoutEffect, useMemo, useState } from 'react'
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
}

type ProcessorPanelDeps = {
  apiHostInput: string
  apiKeysDraft: string | undefined
  entries: FileProcessingMenuEntry[]
  entry: FileProcessingMenuEntry
  onSelectEntry: ProcessorPanelProps['onSelectEntry']
  onSetApiKeys: ProcessorPanelProps['onSetApiKeys']
  onSetCapabilityField: ProcessorPanelProps['onSetCapabilityField']
  onSetDefaultProcessor: ProcessorPanelProps['onSetDefaultProcessor']
  onSetLanguageOptions: ProcessorPanelProps['onSetLanguageOptions']
  processor: FileProcessingMenuEntry['processor']
  processorName: string
  setApiHostInput: Dispatch<SetStateAction<string>>
  setApiKeysDraft: Dispatch<SetStateAction<string | undefined>>
  setModelIdInput: Dispatch<SetStateAction<string>>
  t: ReturnType<typeof useTranslation>['t']
}

function createProcessorPanelActions(depsRef: { current: ProcessorPanelDeps }) {
  let savingKeys: Promise<boolean> | undefined
  let pendingDefaultKey: string | null = null

  const persist = async (action: () => Promise<void>, actionName: string) => {
    try {
      await action()
      return true
    } catch (error) {
      logger.error(`Failed to ${actionName}`, error as Error)
      toast.error(depsRef.current.t('settings.tool.file_processing.errors.save_failed'))
      return false
    }
  }

  const handleApiKeysBlur = async () => {
    if (savingKeys) return savingKeys
    const { apiKeysDraft, entry, onSetApiKeys, processor, setApiKeysDraft } = depsRef.current
    if (!apiKeysDraft?.trim()) {
      setApiKeysDraft(undefined)
      return true
    }
    const keys = splitApiKeyString(formatApiKeys(apiKeysDraft))
    savingKeys = persist(() => onSetApiKeys(processor.id, keys), 'save API keys')
    const saved = await savingKeys
    savingKeys = undefined
    if (saved && depsRef.current.entry.key === entry.key) {
      setApiKeysDraft(undefined)
    }
    return saved
  }

  return {
    commitPendingDefault: async (selectedEntry: FileProcessingMenuEntry) => {
      if (pendingDefaultKey !== selectedEntry.key) {
        return
      }

      const saved = await persist(
        () => depsRef.current.onSetDefaultProcessor(selectedEntry.feature, selectedEntry.processor.id),
        'set default processor'
      )
      if (saved && pendingDefaultKey === selectedEntry.key) {
        pendingDefaultKey = null
      }
    },
    handleApiHostBlur: async () => {
      const { apiHostInput, entry, onSetCapabilityField, processor, setApiHostInput, t } = depsRef.current
      const trimmedApiHost = apiHostInput.trim()
      setApiHostInput(trimmedApiHost)
      if (!validateApiHost(trimmedApiHost)) {
        toast.warning(t('settings.tool.file_processing.errors.invalid_api_host'))
        return
      }
      await persist(() => onSetCapabilityField(processor.id, entry.feature, 'apiHost', trimmedApiHost), 'save API host')
    },
    handleApiKeysBlur,
    handleLanguagesChange: async (value: string | string[]) => {
      const { onSetLanguageOptions, processor } = depsRef.current
      const processorId = processor.id

      if (!supportsLanguageConfig(processorId)) {
        return
      }

      const langs = Array.isArray(value) ? value : []
      await persist(() => onSetLanguageOptions(processorId, langs), 'save language options')
    },
    handleProcessorChange: (processorId: string) => {
      const { entries, entry, onSelectEntry, onSetDefaultProcessor } = depsRef.current
      const selectedEntry = entries.find((item) => item.processor.id === processorId)

      if (!selectedEntry || selectedEntry.key === entry.key) {
        return
      }

      const selectedModel = FILE_PROCESSOR_LOCAL_MODEL[selectedEntry.processor.id]
      pendingDefaultKey = selectedModel ? selectedEntry.key : null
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
    openApiKeyList: async () => {
      const { onSetApiKeys, processor, processorName, t } = depsRef.current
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
    },
    setDoc2xOptionAndPersist: async (
      field: 'modelId' | 'formulaLevel' | 'mergeCrossPageForms',
      value: string | number | boolean
    ) => {
      const { entry, onSetCapabilityField, processor } = depsRef.current
      await persist(() => onSetCapabilityField(processor.id, entry.feature, field, value), `save Doc2X ${field}`)
    },
    setModelIdInputAndPersist: async (value: string) => {
      const { entry, onSetCapabilityField, processor, setModelIdInput } = depsRef.current
      setModelIdInput(value)
      await persist(() => onSetCapabilityField(processor.id, entry.feature, 'modelId', value), 'save model id')
    }
  }
}

export function ProcessorPanel({
  entry,
  entries,
  selectionDisabled = false,
  onSelectEntry,
  onSetApiKeys,
  onSetCapabilityField,
  onSetDefaultProcessor,
  onSetLanguageOptions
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
  const [apiHostInput, setApiHostInput] = useState(entry.capability.apiHost ?? '')
  const [modelIdInput, setModelIdInput] = useState(entry.capability.modelId ?? '')
  const [inputEntryKey, setInputEntryKey] = useState(entry.key)

  if (inputEntryKey !== entry.key) {
    setInputEntryKey(entry.key)
    setApiKeysDraft(undefined)
    setApiHostInput(entry.capability.apiHost ?? '')
    setModelIdInput(entry.capability.modelId ?? '')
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

  const [depsRef] = useState<{ current: ProcessorPanelDeps }>(() => ({
    current: {
      apiHostInput,
      apiKeysDraft,
      entries,
      entry,
      onSelectEntry,
      onSetApiKeys,
      onSetCapabilityField,
      onSetDefaultProcessor,
      onSetLanguageOptions,
      processor,
      processorName,
      setApiHostInput,
      setApiKeysDraft,
      setModelIdInput,
      t
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      apiHostInput,
      apiKeysDraft,
      entries,
      entry,
      onSelectEntry,
      onSetApiKeys,
      onSetCapabilityField,
      onSetDefaultProcessor,
      onSetLanguageOptions,
      processor,
      processorName,
      setApiHostInput,
      setApiKeysDraft,
      setModelIdInput,
      t
    }
  }, [
    apiHostInput,
    apiKeysDraft,
    depsRef,
    entries,
    entry,
    onSelectEntry,
    onSetApiKeys,
    onSetCapabilityField,
    onSetDefaultProcessor,
    onSetLanguageOptions,
    processor,
    processorName,
    t
  ])
  const [actions] = useState(() => createProcessorPanelActions(depsRef))

  return (
    <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-6')}>
      <SettingRow>
        <SettingRowTitle>{t('settings.tool.file_processing.default_engine')}</SettingRowTitle>
        <Select value={processor.id} disabled={selectionDisabled} onValueChange={actions.handleProcessorChange}>
          <SelectTrigger
            size="sm"
            className={cn(
              entry.feature === 'document_to_markdown' ? settingsControlClasses.inlineText : settingsFlatFieldClassName,
              'ml-auto'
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
      </SettingRow>
      <SettingDivider className={settingsFlatDividerClassName} />

      {processor.id === 'minicpm' ? (
        <p className="py-2 text-sm text-muted-foreground">{t(getProcessorDescriptionKey(processor.id))}</p>
      ) : null}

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
                onBlur={() => void actions.handleApiKeysBlur()}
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
                  onClick={() => void actions.openApiKeyList()}>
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
                  onBlur={() => void actions.handleApiHostBlur()}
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
              onBlur={() => void actions.setModelIdInputAndPersist(modelIdInput.trim() || MINICPM_DEFAULT_MODEL)}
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
          onChange={(value) => void actions.setModelIdInputAndPersist(value)}
        />
      ) : null}

      {doc2xCapability ? (
        <>
          <SettingRow>
            <SettingRowTitle>{t('settings.tool.file_processing.processors.doc2x.fields.model')}</SettingRowTitle>
            <Select
              value={doc2xCapability.modelId || 'v2'}
              onValueChange={(value) => void actions.setDoc2xOptionAndPersist('modelId', value)}>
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
              onValueChange={(value) => void actions.setDoc2xOptionAndPersist('formulaLevel', Number(value))}>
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
              onCheckedChange={(checked) => void actions.setDoc2xOptionAndPersist('mergeCrossPageForms', checked)}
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
          onReady={() => actions.commitPendingDefault(entry)}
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
          onChange={(value) => void actions.handleLanguagesChange(value)}
        />
      ) : null}
    </SettingGroup>
  )
}
