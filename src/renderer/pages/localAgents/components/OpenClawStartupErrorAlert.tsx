import { Copy, X } from 'lucide-react'
import { type FC, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button } from '@cherrystudio/ui'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'

import type { OpenClawStartupError, StartupOperation } from '../hooks/useOpenClawGatewayController'

const DETAIL_OPERATION: Record<StartupOperation, string> = {
  'Sync OpenClaw configuration': 'openclaw.sync_config',
  'Start OpenClaw gateway': 'openclaw.start_gateway',
  'Open OpenClaw dashboard': 'openclaw.open_dashboard'
}

interface OpenClawStartupErrorAlertProps {
  startupError: OpenClawStartupError
  onCopy: () => void
  onDismiss: () => void
}

export const OpenClawStartupErrorAlert: FC<OpenClawStartupErrorAlertProps> = ({ startupError, onCopy, onDismiss }) => {
  const { t } = useTranslation()
  // One object per failure, so reopening Details stays on the same occurrence.
  const fault = useMemo(() => startupError.cause ?? { message: startupError.message }, [startupError])
  return (
    <Alert
      type="error"
      showIcon
      message={t('code.launch.error')}
      description={<pre className="selectable font-sans break-words whitespace-pre-wrap">{startupError.message}</pre>}
      action={
        <div className="flex items-center gap-1">
          <ErrorDetailAction
            error={fault}
            message={t('code.launch.error')}
            source="code.openclaw"
            operation={DETAIL_OPERATION[startupError.operation]}
          />
          <Button type="button" variant="outline" size="sm" onClick={onCopy}>
            <Copy size={12} />
            {t('common.copy')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onDismiss}
            aria-label={t('common.close')}
            title={t('common.close')}>
            <X size={14} />
          </Button>
        </div>
      }
    />
  )
}
