import { Download, RotateCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { formatFileSize } from '@renderer/utils/file'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { useModelInstallation } from './useModelInstallation'

/** Installs what these models lack, with the size on the button, or cancels that. Nothing once they are there. */
export function ModelInstall({ bundleIds }: { readonly bundleIds: readonly LocalModelBundleId[] }) {
  const { t } = useTranslation()
  const { missing, failed, downloading, bytes, freeBytes, install, cancel } = useModelInstallation(bundleIds)
  return (
    <>
      {missing && (
        <Button variant="outline" size="sm" onClick={() => void install()}>
          {failed ? <RotateCw aria-hidden className="size-3.5" /> : <Download aria-hidden className="size-3.5" />}
          {failed
            ? t('common.retry')
            : bytes
              ? t('interpretation.settings.install_size', { size: formatFileSize(bytes) })
              : t('interpretation.settings.install')}
        </Button>
      )}
      {downloading && (
        <Button variant="outline" size="sm" onClick={cancel}>
          {t('interpretation.settings.cancel_install')}
        </Button>
      )}
      {missing && freeBytes !== undefined && (
        <p role="alert" className="basis-full pl-6 text-xs">
          {t('interpretation.settings.disk_full', { needed: formatFileSize(bytes), free: formatFileSize(freeBytes) })}
        </p>
      )}
    </>
  )
}
