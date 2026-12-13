import { Download, RefreshCw, SquareCheckBig, X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, HelpTooltip } from '@cherrystudio/ui'
import { LocalModelDownloadProgress } from '@renderer/components/LocalModelDownloadProgress'
import { SettingDivider, SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { useLocalModel } from '@renderer/hooks/useLocalModel'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import { DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY, type LocalModelCapability } from '@shared/data/presets/localModel'

type FileProcessingLocalModelCapability = Extract<LocalModelCapability, 'embedding' | 'ocr'>

const SUBTITLE_KEY = {
  embedding: 'settings.dependencies.localModels.embedding.subtitle',
  ocr: 'settings.dependencies.localModels.ocr.subtitle'
} as const satisfies Record<FileProcessingLocalModelCapability, string>

type LocalModelRequirementProps = {
  capability: FileProcessingLocalModelCapability
  /** The processor's own description, shown either way. */
  description: string
  /** Commits a pending processor selection once this panel observes a ready model. */
  onReady?: () => Promise<void>
}

/**
 * Download state for a processor that needs a local model, rendered inside its
 * settings panel.
 *
 * This is the only reason such a processor is listed while its model is missing:
 * it used to be hidden outright, which left the download reachable only from a
 * settings page the user had no reason to visit. Mounted per processor rather
 * than per row so the status probe fires once, when the panel is open.
 */
export function LocalModelRequirement({ capability, description, onReady }: LocalModelRequirementProps) {
  const { t } = useTranslation()
  const { status, percent, download, cancel } = useLocalModel(DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY[capability])
  const onReadyRef = useRef(onReady)

  useEffect(() => {
    onReadyRef.current = onReady
  }, [onReady])

  useEffect(() => {
    if (status === 'ready') {
      void onReadyRef.current?.()
    }
  }, [status])

  const handleDownload = async () => {
    try {
      await download()
    } catch {
      toast.error(t('settings.dependencies.localModels.notice.downloadFailed'))
    }
  }

  if (status === 'unsupported') {
    return null
  }

  const ready = status === 'ready'
  const downloading = status === 'downloading'

  return (
    <>
      <SettingRow>
        {ready ? (
          <SettingRowTitle className="text-success">
            <SquareCheckBig className="size-3.5 shrink-0" aria-hidden />
            {t('settings.tool.file_processing.processors.local_paddleocr.status.local')}
          </SettingRowTitle>
        ) : (
          <SettingRowTitle>
            {t(SUBTITLE_KEY[capability])} <HelpTooltip content={description} />
          </SettingRowTitle>
        )}
        {downloading ? (
          <Button variant="outline" size="sm" className="ml-auto h-8" onClick={() => void cancel()}>
            <X className="size-3.5" />
            {t('settings.dependencies.localModels.cancel')}
          </Button>
        ) : null}
        {!ready && !downloading ? (
          <Button variant="outline" size="sm" className="ml-auto h-8" onClick={() => void handleDownload()}>
            {status === 'error' ? <RefreshCw className="size-3.5" /> : <Download className="size-3.5" />}
            {t(status === 'error' ? 'common.retry' : 'settings.dependencies.localModels.download')}
          </Button>
        ) : null}
      </SettingRow>
      {downloading ? <LocalModelDownloadProgress percent={percent} className="mt-2" /> : null}
      <SettingDivider className={settingsFlatDividerClassName} />
    </>
  )
}
