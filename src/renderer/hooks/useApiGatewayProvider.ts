import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useApiGateway } from '@renderer/hooks/useApiGateway'
import { loggerService } from '@renderer/services/LoggerService'
import type { Provider } from '@shared/data/types/provider'
import type { ApiGatewayRuntimeAddress } from '@shared/types/apiGateway'
import { gatewayClientOrigin } from '@shared/utils/apiGateway'
import { createCliGatewayProvider } from '@shared/utils/cliConfig'

const DEFAULT_GATEWAY_HOST = '127.0.0.1'
const DEFAULT_GATEWAY_PORT = 23333
const logger = loggerService.withContext('useApiGatewayProvider')

/**
 * The synthetic "Cherry Gateway" entry for the code-CLI provider list, plus the
 * live gateway credential and a lifecycle action. The `provider` flows through the
 * normal provider pipeline (card / model picker / config write), so its
 * `endpointConfigs` point at the local gateway and its `apiKeys` carry a runtime
 * placeholder (the secret lives on `apiKey`, since `Provider.apiKeys` omits key
 * values by schema).
 */
export interface ApiGatewayProviderBundle {
  provider: Provider
  /** Current persisted gateway key; `null` before the gateway has ever started (main generates it lazily). */
  apiKey: string | null
  /** Start the gateway if needed and confirm it is running. */
  ensureRunning: () => Promise<Provider>
  /** Read the persisted key for a CLI config-file write. */
  getApiKey: () => Promise<string>
}

/**
 * Build the synthetic Cherry Gateway provider from the API-gateway preference
 * config and runtime listener address. Returns `null` only when host/port are
 * unavailable (never, given the shipped defaults) so the gateway card is always
 * offered for gateway-capable tools.
 */
export function useApiGatewayProvider(): ApiGatewayProviderBundle | null {
  const { t } = useTranslation()
  const { apiGatewayConfig, apiGatewayRunning, apiGatewayEndpoint, getApiGatewayRuntimeAddress, startApiGateway } =
    useApiGateway()
  const host = apiGatewayConfig.host || DEFAULT_GATEWAY_HOST
  const port = apiGatewayConfig.port || DEFAULT_GATEWAY_PORT
  const apiKey = apiGatewayConfig.apiKey
  const [runtimeAddress, setRuntimeAddress] = useState<ApiGatewayRuntimeAddress | null>(null)
  const wasGatewayRunning = useRef(apiGatewayRunning)

  useEffect(() => {
    const startedExternally = apiGatewayRunning && !wasGatewayRunning.current
    wasGatewayRunning.current = apiGatewayRunning

    if (!apiGatewayRunning) {
      setRuntimeAddress(null)
      return
    }
    if (!startedExternally) return

    let cancelled = false
    getApiGatewayRuntimeAddress()
      .then((address) => {
        if (!cancelled) setRuntimeAddress(address)
      })
      .catch((error) => logger.warn('Failed to synchronize API gateway runtime address', { error }))
    return () => {
      cancelled = true
    }
  }, [apiGatewayRunning, getApiGatewayRuntimeAddress])

  const activeAddress = runtimeAddress ?? (apiGatewayRunning ? apiGatewayEndpoint : null)
  const provider = useMemo(
    () =>
      createCliGatewayProvider(
        gatewayClientOrigin(activeAddress?.host ?? host, activeAddress?.port ?? port),
        t('code.api_gateway.title')
      ),
    [activeAddress?.host, activeAddress?.port, host, port, t]
  )

  const ensureRunning = useCallback(async (): Promise<Provider> => {
    // Main owns the actual listener address. Renderer preferences are desired config and may lag a
    // fallback bind; querying an already-running gateway also avoids re-enabling or restarting it.
    const address = apiGatewayRunning ? await getApiGatewayRuntimeAddress() : await startApiGateway()
    if (!address) {
      throw new Error('Unified Gateway failed to start')
    }
    setRuntimeAddress(address)
    return createCliGatewayProvider(gatewayClientOrigin(address.host, address.port), t('code.api_gateway.title'))
  }, [apiGatewayRunning, getApiGatewayRuntimeAddress, startApiGateway, t])

  const getApiKey = useCallback(async (): Promise<string> => {
    const key = await window.api.preference.get('feature.api_gateway.api_key')
    if (!key) {
      throw new Error('Unified Gateway did not provide a key')
    }
    return key
  }, [])

  return useMemo(() => ({ provider, apiKey, ensureRunning, getApiKey }), [provider, apiKey, ensureRunning, getApiKey])
}
