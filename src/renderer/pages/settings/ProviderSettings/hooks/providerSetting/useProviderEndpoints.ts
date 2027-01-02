import { useCallback, useEffect, useRef, useState } from 'react'

import type { Provider } from '@shared/data/types/provider'
import { isAnthropicProvider, isVertexProvider } from '@shared/utils/provider'
import { getProviderHostTopology } from '@shared/utils/providerTopology'

type ProviderEndpointSnapshot = {
  providerId: string | undefined
  apiHost: string
  anthropicApiHost: string
  apiVersion: string
}

/** Owns endpoint display state for the provider settings connection UI. */
export function useProviderEndpoints(provider: Provider | undefined) {
  const topology = getProviderHostTopology(provider)
  const providerId = provider?.id
  const primaryEndpoint = topology.primaryEndpoint
  const providerApiHost = topology.primaryBaseUrl
  const providerAnthropicHost = topology.anthropicBaseUrl
  const providerApiVersion = provider?.settings?.apiVersion ?? ''
  const isCherryIN = provider?.id === 'cherryin'

  const [apiHost, setApiHostValue] = useState(providerApiHost)
  const [anthropicDraft, setAnthropicDraft] = useState(() => ({
    value: providerAnthropicHost,
    dirty: false,
    revision: 0
  }))
  const anthropicDraftRevisionRef = useRef(0)
  const getAnthropicApiHostRevision = useCallback(() => anthropicDraftRevisionRef.current, [])
  const setAnthropicApiHost = useCallback((value: string) => {
    const revision = ++anthropicDraftRevisionRef.current
    setAnthropicDraft({ value, dirty: true, revision })
  }, [])
  const syncAnthropicApiHost = useCallback((value: string, expectedRevision?: number) => {
    setAnthropicDraft((current) => {
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        return current
      }
      if (current.value === value && !current.dirty) {
        return current
      }
      return { value, dirty: false, revision: current.revision }
    })
  }, [])
  const [apiVersion, setApiVersion] = useState(providerApiVersion)
  const previousServerEndpoint = useRef<ProviderEndpointSnapshot>({
    providerId,
    apiHost: providerApiHost,
    anthropicApiHost: providerAnthropicHost,
    apiVersion: providerApiVersion
  })

  useEffect(() => {
    const previous = previousServerEndpoint.current
    const providerChanged = previous.providerId !== providerId

    setApiHostValue((current) => (providerChanged || current === previous.apiHost ? providerApiHost : current))
    if (providerChanged) {
      const revision = ++anthropicDraftRevisionRef.current
      setAnthropicDraft({ value: providerAnthropicHost, dirty: false, revision })
    } else if (previous.anthropicApiHost !== providerAnthropicHost) {
      // An edit back to the previous server value still belongs to the user until blur.
      setAnthropicDraft((current) =>
        current.dirty ? current : { value: providerAnthropicHost, dirty: false, revision: current.revision }
      )
    }
    setApiVersion((current) => (providerChanged || current === previous.apiVersion ? providerApiVersion : current))

    previousServerEndpoint.current = {
      providerId,
      apiHost: providerApiHost,
      anthropicApiHost: providerAnthropicHost,
      apiVersion: providerApiVersion
    }
  }, [providerId, providerApiHost, providerAnthropicHost, providerApiVersion])

  return {
    apiHost,
    setApiHost: setApiHostValue,
    anthropicApiHost: anthropicDraft.value,
    setAnthropicApiHost,
    syncAnthropicApiHost,
    getAnthropicApiHostRevision,
    apiVersion,
    setApiVersion,
    primaryEndpoint,
    providerApiHost,
    providerAnthropicHost,
    isVertexProvider: provider ? isVertexProvider(provider) : false,
    isAnthropicProvider: provider ? isAnthropicProvider(provider) : false,
    isCherryIN
  }
}
