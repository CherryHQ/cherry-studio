import type { ProviderV3 } from '@ai-sdk/provider'

export type ToolCapability = 'webSearch' | 'fileSearch' | 'codeExecution' | 'urlContext'

export interface ToolFactoryPatch {
  tools?: Record<string, any>
  providerOptions?: Record<string, any>
}

export type ToolFactory<TProvider extends ProviderV3 = ProviderV3> = (
  provider: TProvider
) => (...args: any[]) => ToolFactoryPatch

export type ToolFactoryMap<TProvider extends ProviderV3 = ProviderV3> = {
  [K in ToolCapability]?: ToolFactory<TProvider>
}
