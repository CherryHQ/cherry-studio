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
import { useAppEdition } from '@renderer/hooks/useAppEdition'
import { useAppUpdateState } from '@renderer/hooks/useAppUpdateState'
import { ipcApi } from '@renderer/ipc'
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'

import { EditionComparisonTable } from './EditionComparisonTable'
import { UpgradeReleaseNotes } from './UpgradeReleaseNotes'

const logger = loggerService.withContext('UpdateDialog')

interface ShowParams {
  releaseInfo: UpdateInfo | null
}

type Props = ShowParams & PopupInjectedProps<Record<string, never>>

const PopupContainer: React.FC<Props> = ({ releaseInfo, open, resolve }) => {
  const { t } = useTranslation()
  const [isInstalling, setIsInstalling] = useState(false)
  const [showComparison, setShowComparison] = useState(false)
  const appEdition = useAppEdition()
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
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_auto_minmax(0,1fr)_auto_auto_auto] sm:max-w-[720px]">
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
        </ScrollArea>
        <Divider className="my-0" />
        <div className="space-y-2 py-1">
          <p className="text-sm text-muted-foreground">
            {t('update.edition.sameEditionNote', {
              edition: appEdition === 'cn' ? t('settings.about.edition.cn') : t('settings.about.edition.global')
            })}
          </p>
          <p className="text-sm text-muted-foreground">{t('update.edition.backupHint')}</p>
          <Button variant="outline" size="sm" onClick={() => setShowComparison((open) => !open)}>
            {t('update.edition.viewComparison')}
          </Button>
          {showComparison && <EditionComparisonTable />}
        </div>
        <Divider className="my-0" />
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
