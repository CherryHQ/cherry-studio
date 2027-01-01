import { Check, Trash2, TriangleAlert } from 'lucide-react'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Switch } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { LocalModelDownloadProgress } from '@renderer/components/LocalModelDownloadProgress'
import { useLocalModel } from '@renderer/hooks/useLocalModel'
import { useLocalModelCatalog } from '@renderer/hooks/useLocalModelCatalog'
import { useUninstallLocalModel } from '@renderer/hooks/useUninstallLocalModel'
import { formatFileSize } from '@renderer/utils/file'
import { DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK } from '@shared/data/presets/localModel'

import { ModelInstall } from './ModelInstall'
import { Setting, SettingPanel } from './Setting'

const logger = loggerService.withContext('LiveInterpreterSettings')

const SPEAKER_MODEL = DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK.diarization

/** Whether captions say who speaks, and the model that this takes. */
export function SpeakerPanel() {
  const { t } = useTranslation()
  const toggle = useRef<HTMLButtonElement>(null)
  const [enabled, saveEnabled] = usePreference('feature.interpretation.speakers.enabled')
  const { status, percent, isStatusResolved } = useLocalModel(SPEAKER_MODEL)
  const label = t('interpretation.settings.speaker_labels')
  const unsupported = status === 'unsupported'
  const missing = isStatusResolved && (status === 'not_downloaded' || status === 'error')

  return (
    <SettingPanel title={t('interpretation.settings.speakers')}>
      <Setting label={label} hint={t('interpretation.settings.speaker_labels_hint')}>
        <Switch
          ref={toggle}
          size="sm"
          aria-label={label}
          checked={enabled}
          disabled={unsupported && !enabled}
          onCheckedChange={(on) =>
            void saveEnabled(on).catch((error: unknown) =>
              logger.error('Failed to save whether captions say who speaks', error as Error)
            )
          }
        />
      </Setting>
      {unsupported && (
        <p className="text-xs text-muted-foreground">{t('interpretation.settings.speaker_model_unsupported')}</p>
      )}
      {enabled && missing && (
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
          <p role="alert" className="flex min-w-0 items-center gap-2 text-sm">
            <TriangleAlert aria-hidden className="size-4 shrink-0 text-warning" />
            {status === 'error'
              ? t('interpretation.settings.download_failed', { name: t('interpretation.settings.speaker_model') })
              : t('interpretation.settings.speaker_model_missing')}
          </p>
          <ModelInstall bundleIds={[SPEAKER_MODEL]} />
        </div>
      )}
      {status === 'downloading' && (
        <div className="mt-2 rounded-lg bg-accent/50 px-3 py-2">
          <div className="flex items-center gap-3 text-sm">
            <span className="min-w-0 flex-1 truncate">{t('interpretation.settings.speaker_model')}</span>
            <ModelInstall bundleIds={[SPEAKER_MODEL]} />
          </div>
          <LocalModelDownloadProgress percent={Math.round(percent)} className="mt-2" />
        </div>
      )}
      {status === 'ready' && <InstalledModel onRemoved={() => toggle.current?.focus()} />}
    </SettingPanel>
  )
}

function InstalledModel({ onRemoved }: { readonly onRemoved: () => void }) {
  const { t } = useTranslation()
  const name = t('interpretation.settings.speaker_model')
  const size = useLocalModelCatalog().data?.models.find(({ id }) => id === SPEAKER_MODEL)?.weightBytes
  const { removing, uninstall } = useUninstallLocalModel(SPEAKER_MODEL, name)
  return (
    <div className="mt-2 flex items-center gap-3 rounded-lg bg-accent/50 px-3 py-2">
      <span className="min-w-0 flex-1 truncate text-sm">
        {name}
        {size !== undefined && (
          <span className="ml-2 text-xs text-muted-foreground tabular-nums">{formatFileSize(size)}</span>
        )}
      </span>
      <span className="flex shrink-0 items-center gap-1.5 text-xs">
        <Check aria-hidden className="size-3.5 text-success" />
        {t('interpretation.settings.model_installed')}
      </span>
      <Button
        variant="outline"
        size="sm"
        loading={removing}
        onClick={async () => {
          // This button is gone with the model.
          if (await uninstall()) onRemoved()
        }}>
        {!removing && <Trash2 aria-hidden className="size-3.5" />}
        {t('common.delete')}
      </Button>
    </div>
  )
}
