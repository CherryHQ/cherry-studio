import type { FC } from 'react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { SettingsContentColumn, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { useAvailableFileProcessors } from '@renderer/hooks/useAvailableFileProcessors'
import { useTheme } from '@renderer/hooks/useTheme'

import { ProcessorPanel } from './components/ProcessorPanel'
import { useFileProcessingPreferences } from './hooks/useFileProcessingPreferences'
import { type FileProcessingMenuEntry, getFeatureSections } from './utils/fileProcessingMeta'

const EMPTY_MENU_ENTRIES: FileProcessingMenuEntry[] = []

const DocumentProcessingSettings: FC = () => {
  const { t } = useTranslation()
  const { theme: themeMode } = useTheme()
  const {
    defaultDocumentProcessor,
    processors,
    hasProcessorOptions,
    resetProcessorOptions,
    setApiKeys,
    setCapabilityField,
    setDefaultProcessor,
    setLanguageOptions
  } = useFileProcessingPreferences()

  const availableProcessors = useAvailableFileProcessors()
  const visibleProcessorIds = useMemo(
    () =>
      availableProcessors.status === 'ready' || !defaultDocumentProcessor
        ? availableProcessors.processorIds
        : new Set([defaultDocumentProcessor]),
    [availableProcessors.processorIds, availableProcessors.status, defaultDocumentProcessor]
  )
  const menuEntries = useMemo(
    () =>
      getFeatureSections(processors, visibleProcessorIds).find((section) => section.feature === 'document_to_markdown')
        ?.entries ?? EMPTY_MENU_ENTRIES,
    [processors, visibleProcessorIds]
  )

  const [activeKey, setActiveKey] = useState(
    () => menuEntries.find((entry) => entry.processor.id === defaultDocumentProcessor)?.key ?? menuEntries[0]?.key ?? ''
  )

  useEffect(() => {
    setActiveKey(
      menuEntries.find((entry) => entry.processor.id === defaultDocumentProcessor)?.key ?? menuEntries[0]?.key ?? ''
    )
  }, [defaultDocumentProcessor, menuEntries])

  const activeEntry = menuEntries.find((entry) => entry.key === activeKey) ?? menuEntries[0]

  return (
    <SettingsContentColumn theme={themeMode}>
      <SettingsPageHeader
        title={t('settings.tool.file_processing.features.document_to_markdown.title')}
        help={t('settings.tool.file_processing.features.document_to_markdown.tooltip')}
      />
      {activeEntry ? (
        <ProcessorPanel
          entry={activeEntry}
          entries={menuEntries}
          selectionDisabled={availableProcessors.status !== 'ready'}
          onSelectEntry={(entry) => setActiveKey(entry.key)}
          onSetApiKeys={setApiKeys}
          onSetCapabilityField={setCapabilityField}
          onSetDefaultProcessor={setDefaultProcessor}
          onSetLanguageOptions={setLanguageOptions}
          optionsResettable={hasProcessorOptions(activeEntry.processor.id)}
          onResetOptions={resetProcessorOptions}
        />
      ) : availableProcessors.status === 'error' ? (
        <div className="flex h-full min-h-55 items-center justify-center text-sm text-foreground-tertiary">
          {t('settings.tool.file_processing.errors.load_processors_failed')}
        </div>
      ) : (
        <div className="flex h-full min-h-55 items-center justify-center text-sm text-foreground-tertiary">
          {t('common.no_results')}
        </div>
      )}
    </SettingsContentColumn>
  )
}

export default DocumentProcessingSettings
