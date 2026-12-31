import type { EndpointType, RuntimeModel } from '../types/model'
import type { RuntimeProvider } from '../types/provider'
import { type ResolvedEndpoint, resolveProviderOptionsKey, resolveWireModelId } from '../wire/endpoint'
import { getReplayRouteId } from '../wire/replayContracts'

export interface PortableSdkConfig<
  TProviderId extends string = string,
  TSettings extends Record<string, any> = Record<string, any>
> {
  readonly providerId: TProviderId
  readonly providerOptionsKey: string
  readonly providerSettings: TSettings
  readonly modelId: string
  readonly conversationHeader?: string
}

export function assemblePortableSdkConfig<
  TConfig extends {
    readonly providerId: string
    readonly providerSettings: Record<string, any>
    readonly conversationHeader?: string
  }
>(input: {
  provider: Pick<RuntimeProvider, 'id'>
  model: Pick<RuntimeModel, 'id' | 'apiModelId'>
  resolvedEndpoint: ResolvedEndpoint
  config: TConfig
}): PortableSdkConfig<TConfig['providerId'], TConfig['providerSettings']> & TConfig {
  return {
    ...input.config,
    providerOptionsKey: resolveProviderOptionsKey(input.config.providerId, {
      actualProviderId: input.provider.id,
      endpointType: input.resolvedEndpoint.endpointType,
      gatewayProviderOptionsKey: input.resolvedEndpoint.providerOptionsKey
    }),
    modelId: resolveWireModelId(input.model, input.resolvedEndpoint.endpointType)
  }
}

export function resolvePortableReplayRouteId(input: {
  provider: Pick<RuntimeProvider, 'id'>
  model: Pick<RuntimeModel, 'id' | 'apiModelId'>
  endpointType: EndpointType | undefined
  config: {
    readonly providerId: string
    readonly providerSettings?: object
  }
}) {
  return getReplayRouteId(input.provider.id, input.endpointType, {
    providerId: input.config.providerId,
    providerSettings: input.config.providerSettings ?? {},
    modelId: resolveWireModelId(input.model, input.endpointType)
  })
}
