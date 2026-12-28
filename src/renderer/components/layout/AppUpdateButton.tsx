import { CircleArrowUp } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip, type TooltipProps } from '@cherrystudio/ui'
import { useAppUpdateState } from '@renderer/hooks/useAppUpdateState'
import { appUpdateCheckService } from '@renderer/services/AppUpdateCheckService'
import { cn } from '@renderer/utils/style'

export function AppUpdateButton({
  className,
  placement = 'bottom'
}: {
  className?: string
  placement?: TooltipProps['placement']
}) {
  const { t } = useTranslation()
  const { appUpdateState } = useAppUpdateState()
  const releaseInfo = appUpdateState.info
  if (!appUpdateState.available || !appUpdateState.downloaded || !releaseInfo) return null

  const handleUpdateClick = () => {
    void appUpdateCheckService.presentDownloadedUpdate(releaseInfo)
  }

  const updateLabel = t('settings.about.updateAvailable', { version: releaseInfo.version })

  return (
    <Tooltip content={updateLabel} placement={placement} delay={800}>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={updateLabel}
        onClick={handleUpdateClick}
        className={cn(
          'flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-accent',
          className
        )}>
        <CircleArrowUp className="lucide-custom size-[18px] text-success" strokeWidth={1.8} />
      </Button>
    </Tooltip>
  )
}
