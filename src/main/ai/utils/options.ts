import type { JSONValue } from 'ai'

import {
  applyServiceTierToProviderOptions,
  buildCapabilityProviderOptions as buildPortableCapabilityProviderOptions,
  buildResolvedReasoningProviderOptions,
  extractAiSdkStandardParams,
  isCustomProviderNamespace,
  mergeCustomProviderParameters,
  type ResolvedReasoningInvocation,
  resolveServiceTierWireValue
} from '@cherrystudio/model-runtime/runtime'
import { loggerService } from '@logger'
import type { EndpointType, Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { AppProviderId, ProviderCapabilities } from '../types'

const logger = loggerService.withContext('aiCore.utils.options')

export {
  applyServiceTierToProviderOptions,
  buildResolvedReasoningProviderOptions,
  extractAiSdkStandardParams,
  isCustomProviderNamespace,
  mergeCustomProviderParameters,
  resolveServiceTierWireValue
}

export function buildCapabilityProviderOptions(
  model: Model,
  actualProvider: Provider,
  capabilities: Pick<ProviderCapabilities, 'enableReasoning' | 'enableWebSearch' | 'enableGenerateImage'>,
  context: {
    aiSdkProviderId: AppProviderId
    runtimeProviderId: AppProviderId
    providerOptionsKey: string
    endpointType: EndpointType | undefined
    reasoning: ResolvedReasoningInvocation
  }
): Record<string, Record<string, JSONValue>> {
  return buildPortableCapabilityProviderOptions(model, actualProvider, capabilities, context, logger)
}
