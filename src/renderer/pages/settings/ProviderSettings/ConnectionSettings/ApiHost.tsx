import { useState } from 'react'

import { useProvider, useProviderMutations, useProviderPreset } from '@renderer/hooks/useProvider'
import { isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import { isModelRoutedGatewayProvider } from '@shared/data/presets/gatewayChatRouting'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { isAIGatewayProvider, isAzureOpenAIProvider, isVertexProvider } from '@shared/utils/provider'
import { getProviderHostTopology } from '@shared/utils/providerTopology'

import { useProviderEndpointActions } from '../hooks/providerSetting/useProviderEndpointActions'
import { useProviderEndpoints } from '../hooks/providerSetting/useProviderEndpoints'
import { useProviderHostPreview } from '../hooks/providerSetting/useProviderHostPreview'
import { useProviderMeta } from '../hooks/providerSetting/useProviderMeta'
import { AnthropicApiHostField, ApiHostField, ApiHostSection, AzureApiVersionField } from './ApiHostFields'
import ProviderCustomHeaderDrawer from './ProviderCustomHeaderDrawer'

const ENDPOINT_CONFIG_PRESET_FIELDS = ['endpointConfigs'] as const

interface ApiHostProps {
  providerId: string
  onRequestModelPullGuide?: () => void
}

export default function ApiHost({ providerId, onRequestModelPullGuide }: ApiHostProps) {
  const { provider } = useProvider(providerId)
  const { updateProvider } = useProviderMutations(providerId)
  const [customHeaderOpen, setCustomHeaderOpen] = useState(false)
  const [apiHostEdited, setApiHostEdited] = useState(false)
  const [anthropicApiHostEdited, setAnthropicApiHostEdited] = useState(false)
  const meta = useProviderMeta(providerId)
  const { primaryEndpoint, apiHost, setApiHost, anthropicApiHost, setAnthropicApiHost, apiVersion, setApiVersion } =
    useProviderEndpoints(provider)
  const topology = getProviderHostTopology(provider)
  const { data: preset } = useProviderPreset(providerId, ENDPOINT_CONFIG_PRESET_FIELDS)
  // Factory-default host for the primary endpoint (registry-sourced); '' for custom providers.
  const defaultApiHost = preset?.endpointConfigs?.[topology.primaryEndpoint]?.baseUrl ?? ''
  const isAnthropicPrimaryEndpoint = primaryEndpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
  // Azure, Vertex and the Vercel AI Gateway share the chat/responses protocol
  // ids but own their URL contracts (deployment URLs, publisher base URLs,
  // `/language-model`), so a generic `<host>/chat/completions` preview would
  // mislead. GitHub Copilot is excluded for a different reason: its adapter
  // chooses `/responses` vs `/chat/completions` per model id (`gpt-5*`/
  // `gpt-6*` take Responses), so no static preview path is exact either.
  // AiHubMix and Dmxapi also switch endpoints per model (`resolveGatewayChatRoute`),
  // so their primary endpoint preview cannot represent every model. Their API
  // host field explains that the endpoint depends on the model instead of
  // showing a static URL; Dmxapi's settings page hides this generic field in
  // favor of its platform selector.
  // Only show the preview where the path is derivable. The gateway/copilot
  // adapter checks cover migrated custom rows whose id is not the canonical
  // id: production routes by `adapterFamily`, not provider id.
  const isGatewayAdapter =
    provider !== undefined &&
    (provider.endpointConfigs?.[primaryEndpoint]?.adapterFamily === 'gateway' || isAIGatewayProvider(provider))
  const isModelRoutedGateway = provider !== undefined && isModelRoutedGatewayProvider(provider)
  const isCopilotAdapter =
    provider !== undefined &&
    (provider.endpointConfigs?.[primaryEndpoint]?.adapterFamily === 'github-copilot-openai-compatible' ||
      provider.id === 'copilot' ||
      provider.presetProviderId === 'copilot')
  // Same non-derivable adapter families the preview helper suppresses, plus
  // managed Cherry Cloud (its builder ignores the configured host). Mirrored
  // here so the render gate never passes a preview the helper would hide.
  const primaryAdapterFamily = provider?.endpointConfigs?.[primaryEndpoint]?.adapterFamily
  const isNonDerivableAdapterFamily =
    primaryAdapterFamily !== undefined &&
    [
      'azure',
      'azure-responses',
      'google-vertex',
      'google-vertex-anthropic',
      'google-vertex-maas',
      'bedrock',
      'comfyui'
    ].includes(primaryAdapterFamily)
  const isHostPreviewable =
    (primaryEndpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS ||
      primaryEndpoint === ENDPOINT_TYPE.OPENAI_RESPONSES ||
      primaryEndpoint === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) &&
    provider !== undefined &&
    !isManagedCherryCloudModel(provider.id) &&
    !isNonDerivableAdapterFamily &&
    !isAzureOpenAIProvider(provider) &&
    !isVertexProvider(provider) &&
    !isGatewayAdapter &&
    !isModelRoutedGateway &&
    !isCopilotAdapter
  const hostPreview = useProviderHostPreview({
    provider,
    apiHost,
    anthropicApiHost,
    defaultApiHost
  })
  const endpointActions = useProviderEndpointActions({
    provider,
    primaryEndpoint: topology.primaryEndpoint,
    apiHost,
    setApiHost,
    providerApiHost: topology.primaryBaseUrl,
    providerAnthropicHost: topology.anthropicBaseUrl,
    anthropicApiHost,
    setAnthropicApiHost,
    apiVersion,
    defaultApiHost,
    patchProvider: updateProvider
  })
  const handleApiHostChange = (value: string) => {
    setApiHostEdited(true)
    setApiHost(value)
  }
  const handleApiHostCommit = async () => {
    const committed = await endpointActions.commitApiHost()
    if (committed && apiHostEdited) {
      setApiHostEdited(false)
      onRequestModelPullGuide?.()
    }
  }
  const handleAnthropicApiHostChange = (value: string) => {
    setAnthropicApiHostEdited(true)
    setAnthropicApiHost(value)
  }
  const handleAnthropicApiHostCommit = async () => {
    const committed = await endpointActions.commitAnthropicApiHost()
    if (committed && anthropicApiHostEdited) {
      setAnthropicApiHostEdited(false)
      onRequestModelPullGuide?.()
    }
  }

  if (!provider) {
    return null
  }

  if (!meta.isConnectionFieldVisible) {
    return meta.isAzureOpenAI ? (
      <ApiHostSection>
        <AzureApiVersionField
          apiVersion={apiVersion}
          onApiVersionChange={setApiVersion}
          onApiVersionCommit={endpointActions.commitApiVersion}
        />
      </ApiHostSection>
    ) : null
  }

  return (
    <>
      <ApiHostSection id="setting-provider-api-host">
        {!isAnthropicPrimaryEndpoint ? (
          <ApiHostField
            providerIdForSettings={provider.id}
            apiHost={apiHost}
            hostPreview={isHostPreviewable ? hostPreview.hostPreview : ''}
            isModelRoutedGateway={isModelRoutedGateway}
            isCherryIN={meta.isCherryIN}
            isChineseUser={meta.isChineseUser}
            isVertexAI={provider.id === 'vertexai'}
            isApiHostResettable={hostPreview.isApiHostResettable}
            onApiHostChange={handleApiHostChange}
            onApiHostCommit={() => void handleApiHostCommit()}
            onResetApiHost={endpointActions.resetApiHost}
            onOpenRequestConfig={() => setCustomHeaderOpen(true)}
          />
        ) : (
          <AnthropicApiHostField
            anthropicApiHost={anthropicApiHost}
            anthropicHostPreview={hostPreview.anthropicHostPreview}
            onAnthropicApiHostChange={handleAnthropicApiHostChange}
            onAnthropicApiHostCommit={() => void handleAnthropicApiHostCommit()}
            onOpenRequestConfig={() => setCustomHeaderOpen(true)}
          />
        )}
        {meta.isAzureOpenAI && (
          <AzureApiVersionField
            className="mt-4"
            apiVersion={apiVersion}
            onApiVersionChange={setApiVersion}
            onApiVersionCommit={endpointActions.commitApiVersion}
          />
        )}
      </ApiHostSection>
      <ProviderCustomHeaderDrawer
        providerId={providerId}
        open={customHeaderOpen}
        onClose={() => setCustomHeaderOpen(false)}
      />
    </>
  )
}
