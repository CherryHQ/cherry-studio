import type { UpdateInfo } from 'builder-util-runtime'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Divider,
  ScrollArea
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { useAppUpdateState } from '@renderer/hooks/useAppUpdateState'
import { ipcApi } from '@renderer/ipc'
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { getEditionLabelKey } from '@renderer/utils/editionInfo'
import type { AppEdition } from '@shared/types/appEdition'

import { EditionComparisonTable } from './EditionComparisonTable'
import { UpgradeReleaseNotes } from './UpgradeReleaseNotes'

const logger = loggerService.withContext('UpdateDialog')

interface ShowParams {
  releaseInfo: UpdateInfo | null
}

type Props = ShowParams & PopupInjectedProps<Record<string, never>>

function getPackageEdition(): AppEdition {
  return typeof __APP_EDITION__ !== 'undefined' ? __APP_EDITION__ : 'global'
}

const PopupContainer: React.FC<Props> = ({ releaseInfo, open, resolve }) => {
  const { t } = useTranslation()
  const [isInstalling, setIsInstalling] = useState(false)
  const [showComparison, setShowComparison] = useState(false)
  // Match the updater's `X-Edition` header: the installed package edition, not
  // the runtime region edition derived from system region/account.
  const packageEdition = getPackageEdition()
  const { updateAppUpdateState } = useAppUpdateState()
  useEffect(() => {
    if (releaseInfo) {
      logger.info('Update dialog opened', { version: releaseInfo.version })
    }
  }, [releaseInfo])

  const handleInstall = async () => {
    setIsInstalling(true)
    try {
      // [v2] Removed: Redux persistor flush is no longer needed after v2 data refactoring
      // await handleSaveData()
      await ipcApi.request('app.updater.quit_and_install')
      resolve({})
    } catch (error) {
      logger.error('Failed to save data before update', error as Error)
      setIsInstalling(false)
      toast.error(t('update.saveDataError'))
    }
  }

  const onCancel = () => {
    updateAppUpdateState({ manualCheck: false })
    resolve({})
  }

  const onIgnore = () => {
    updateAppUpdateState({ ignore: true, manualCheck: false })
    resolve({})
  }

  const onOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      onCancel()
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_auto_minmax(0,1fr)_auto] sm:max-w-[720px]">
        <DialogHeader className="pr-8">
          <DialogTitle>{t('update.title')}</DialogTitle>
          <p className="text-sm text-muted-foreground">
            {t('update.message').replace('{{version}}', releaseInfo?.version || '')}
          </p>
        </DialogHeader>
        <Divider className="my-0" />
        <ScrollArea
          contentProps={{ className: 'pr-2' }}
          viewportProps={{ className: 'overflow-x-hidden' }}
          className="min-h-0 max-h-96">
          {releaseInfo ? <UpgradeReleaseNotes releaseInfo={releaseInfo} /> : t('update.noReleaseNotes')}
          <div className="space-y-2 py-3">
            <p className="text-sm text-muted-foreground">
              {t('update.edition.sameEditionNote', {
                edition: t(getEditionLabelKey(packageEdition))
              })}
            </p>
            <p className="text-sm text-muted-foreground">{t('update.edition.backupHint')}</p>
            <Button variant="outline" size="sm" onClick={() => setShowComparison((open) => !open)}>
              {t('update.edition.viewComparison')}
            </Button>
            {showComparison && (
              <div className="max-h-64 overflow-y-auto pr-1">
                <EditionComparisonTable />
              </div>
            )}
          </div>
        </ScrollArea>
        <DialogFooter>
          <Button variant="outline" onClick={onIgnore} disabled={isInstalling}>
            {t('update.later')}
          </Button>
          <Button onClick={handleInstall} loading={isInstalling}>
            {t('update.install')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const UpdateDialogPopup = createPopup<ShowParams, Record<string, never>>(PopupContainer, { dismissResult: {} })

export default UpdateDialogPopup
