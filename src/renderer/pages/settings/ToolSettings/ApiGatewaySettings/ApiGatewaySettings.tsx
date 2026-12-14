import { useTranslation } from 'react-i18next'

import { ApiGatewayContent } from '@renderer/components/ApiGatewayPanel'

const ApiGatewaySettings = () => {
  const { t } = useTranslation()
  return <ApiGatewayContent title={t('apiGateway.title')} settingsLayout />
}

export default ApiGatewaySettings
