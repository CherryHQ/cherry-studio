import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'

import { ApiGatewayContent } from '@renderer/components/ApiGatewayPanel'
import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { cn } from '@renderer/utils/style'

export default function ApiGatewayPage() {
  const { t } = useTranslation()
  const isMacTransparentWindow = useMacTransparentWindow()
  return (
    <div
      data-ui="api-gateway.view"
      style={isMacTransparentWindow ? ({ '--settings-group-background': 'transparent' } as CSSProperties) : undefined}
      className={cn(
        'flex h-full min-h-0 flex-col dark:[--settings-group-background:color-mix(in_srgb,var(--foreground)_3.5%,transparent)]',
        isMacTransparentWindow ? 'bg-transparent' : 'bg-background'
      )}>
      <ApiGatewayContent title={t('apiGateway.title')} settingsLayout />
    </div>
  )
}
