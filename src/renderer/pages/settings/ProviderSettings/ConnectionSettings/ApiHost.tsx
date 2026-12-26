import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@cherrystudio/ui'
import { useProvider, useProviderMutations, useProviderPreset } from '@renderer/hooks/useProvider'
import { isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { isAIGatewayProvider, isAzureOpenAIProvider, isVertexProvider, matchesPreset } from '@shared/utils/provider'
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
  const { t } = useTranslation()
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
  // Only show the preview where the path is derivable. The gateway/copilot
  // adapter checks cover migrated custom rows whose id is not the canonical
  // id: production routes by `adapterFamily`, not provider id.
  const isGatewayAdapter =
    provider !== undefined &&
    (provider.endpointConfigs?.[primaryEndpoint]?.adapterFamily === 'gateway' || isAIGatewayProvider(provider))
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

  const connectionFields = (
    <>
      {!isAnthropicPrimaryEndpoint ? (
        <ApiHostField
          providerIdForSettings={provider.id}
          apiHost={apiHost}
          hostPreview={isHostPreviewable ? hostPreview.hostPreview : ''}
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
    </>
  )

  return (
    <>
      <ApiHostSection id="setting-provider-api-host">
        {matchesPreset(provider, 'acedatacloud') ? (
          <Accordion key={providerId} type="single" collapsible>
            <AccordionItem value="connection" className="border-0">
              <AccordionTrigger className="min-h-10 cursor-pointer py-0 text-xs font-normal text-muted-foreground hover:text-foreground">
                {t('common.advanced_settings')}
              </AccordionTrigger>
              <AccordionContent className="pt-3 pb-0">{connectionFields}</AccordionContent>
            </AccordionItem>
          </Accordion>
        ) : (
          connectionFields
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
