import { lazy, Suspense, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { resolveEndpointConnection } from '@cherrystudio/provider-registry'
import { Button } from '@cherrystudio/ui'
import type { EndpointType } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { MODEL_ENDPOINT_OPTIONS } from './helpers'

const ProviderCustomHeaderDrawer = lazy(() => import('../../ConnectionSettings/ProviderCustomHeaderDrawer'))

export function ModelConnectionWarning({ provider, endpoints }: { provider: Provider; endpoints: EndpointType[] }) {
  const { t } = useTranslation()
  const [configure, setConfigure] = useState(false)
  const effectiveEndpoints = endpoints.length
    ? endpoints
    : provider.defaultChatEndpoint
      ? [provider.defaultChatEndpoint]
      : []
  const missing = effectiveEndpoints.filter((endpoint) => {
    const adapter = provider.endpointConfigs?.[endpoint]?.adapterFamily
    return (
      !resolveEndpointConnection(provider, endpoint) &&
      !['google-vertex', 'google-vertex-anthropic', 'bedrock'].includes(adapter ?? '')
    )
  })
  if (!missing.length && !configure) return null
  return (
    <>
      {missing.length > 0 && (
        <div
          role="alert"
          className="space-y-2 rounded-md border border-warning-border bg-warning-subtle p-3 text-warning-subtle-foreground text-xs">
          <p>
            {t('settings.models.defaults.missing_connection', {
              endpoint: missing
                .map((endpoint) => {
                  const option = MODEL_ENDPOINT_OPTIONS.find((option) => option.id === endpoint)
                  return option ? t(option.label) : endpoint
                })
                .join(', ')
            })}
          </p>
          <Button type="button" variant="link" size="sm" onClick={() => setConfigure(true)}>
            {t('settings.models.defaults.configure_connection')}
          </Button>
        </div>
      )}
      {configure && (
        <Suspense fallback={null}>
          <ProviderCustomHeaderDrawer providerId={provider.id} open onClose={() => setConfigure(false)} />
        </Suspense>
      )}
    </>
  )
}
