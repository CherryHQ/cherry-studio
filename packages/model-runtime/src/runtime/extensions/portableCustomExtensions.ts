import type { GatewayProviderSettings } from '@ai-sdk/gateway'
import type { ProviderV3 } from '@ai-sdk/provider'
import type { OllamaProviderSettings } from 'ollama-ai-provider-v2'

import type { AihubmixProviderSettings } from '../../providers/aihubmix/aihubmixProvider'
import type { DashScopeProviderSettings } from '../../providers/dashscope/dashscopeProvider'
import type { DmxapiProviderSettings } from '../../providers/dmxapi/dmxapiProvider'
import type { MinimaxProviderSettings } from '../../providers/minimax/minimaxProvider'
import type { ModelscopeProviderSettings } from '../../providers/modelscope/modelscopeProvider'
import {
  createKimiWebSearchToolFor,
  KIMI_WEB_SEARCH_TOOL_NAME,
  type KimiFormulaCredentials,
  type MoonshotProvider,
  type MoonshotProviderSettings
} from '../../providers/moonshotProvider'
import type { NewApiProviderSettings } from '../../providers/newapiProvider'
import type { OvmsProviderSettings } from '../../providers/ovms/ovmsProvider'
import type { PpioProviderSettings } from '../../providers/ppio/ppioProvider'
import type { SiliconProviderSettings } from '../../providers/silicon/siliconProvider'
import type { TokenhubProviderSettings } from '../../providers/tokenhub/tokenhubProvider'
import type { ZhipuProviderSettings } from '../../providers/zhipuProvider'
import { ProviderExtension, type ProviderExtensionConfig } from './ProviderExtension'

export const GatewayExtension = ProviderExtension.create({
  name: 'gateway',
  aliases: ['ai-gateway'] as const,
  supportsImageGeneration: true,
  create: async (settings) =>
    (await import('../../providers/gateway/gatewayProvider')).createGatewayWithImageModel(settings)
} as const satisfies ProviderExtensionConfig<GatewayProviderSettings, ProviderV3, 'gateway'>)

export const OllamaExtension = ProviderExtension.create({
  name: 'ollama',
  supportsImageGeneration: true,
  create: async (options?: OllamaProviderSettings) =>
    (await import('../../providers/ollama/ollamaProvider')).createOllamaWithImageModel(options)
} as const satisfies ProviderExtensionConfig<OllamaProviderSettings, ProviderV3, 'ollama'>)

export const MinimaxExtension = ProviderExtension.create({
  name: 'minimax',
  aliases: ['minimax-global'] as const,
  supportsImageGeneration: true,
  create: async (settings) => (await import('../../providers/minimax/minimaxProvider')).createMinimaxProvider(settings)
} as const satisfies ProviderExtensionConfig<MinimaxProviderSettings, ProviderV3, 'minimax'>)

export const MoonshotExtension = ProviderExtension.create({
  name: 'moonshot',
  aliases: ['moonshot-global'] as const,
  supportsImageGeneration: false,
  create: async (settings) => (await import('../../providers/moonshotProvider')).createMoonshotProvider(settings),
  toolFactories: {
    webSearch:
      () =>
      (credentials: KimiFormulaCredentials = {}) => ({
        tools: {
          [KIMI_WEB_SEARCH_TOOL_NAME]: createKimiWebSearchToolFor(credentials)
        }
      })
  }
} as const satisfies ProviderExtensionConfig<MoonshotProviderSettings, MoonshotProvider, 'moonshot'>)

export const AiHubMixExtension = ProviderExtension.create({
  name: 'aihubmix',
  supportsImageGeneration: true,
  create: async (settings) => (await import('../../providers/aihubmix/aihubmixProvider')).createAihubmix(settings)
} as const satisfies ProviderExtensionConfig<AihubmixProviderSettings, ProviderV3, 'aihubmix'>)

export const NewApiExtension = ProviderExtension.create({
  name: 'newapi',
  aliases: ['new-api', 'o3'] as const,
  supportsImageGeneration: true,
  create: async (settings) => (await import('../../providers/newapiProvider')).createNewApi(settings)
} as const satisfies ProviderExtensionConfig<NewApiProviderSettings, ProviderV3, 'newapi'>)

export const PpioExtension = ProviderExtension.create({
  name: 'ppio',
  supportsImageGeneration: true,
  create: async (settings) => (await import('../../providers/ppio/ppioProvider')).createPpioProvider(settings)
} as const satisfies ProviderExtensionConfig<PpioProviderSettings, ProviderV3, 'ppio'>)

export const DmxapiExtension = ProviderExtension.create({
  name: 'dmxapi',
  supportsImageGeneration: true,
  create: async (settings) => (await import('../../providers/dmxapi/dmxapiProvider')).createDmxapiProvider(settings)
} as const satisfies ProviderExtensionConfig<DmxapiProviderSettings, ProviderV3, 'dmxapi'>)

export const SiliconExtension = ProviderExtension.create({
  name: 'silicon',
  supportsImageGeneration: true,
  create: async (settings) => (await import('../../providers/silicon/siliconProvider')).createSiliconProvider(settings)
} as const satisfies ProviderExtensionConfig<SiliconProviderSettings, ProviderV3, 'silicon'>)

export const ZhipuExtension = ProviderExtension.create({
  name: 'zhipu',
  supportsImageGeneration: true,
  create: async (settings) => (await import('../../providers/zhipuProvider')).createZhipuProvider(settings)
} as const satisfies ProviderExtensionConfig<ZhipuProviderSettings, ProviderV3, 'zhipu'>)

export const OvmsExtension = ProviderExtension.create({
  name: 'ovms',
  supportsImageGeneration: true,
  create: async (settings) => (await import('../../providers/ovms/ovmsProvider')).createOvmsProvider(settings)
} as const satisfies ProviderExtensionConfig<OvmsProviderSettings, ProviderV3, 'ovms'>)

export const ModelscopeExtension = ProviderExtension.create({
  name: 'modelscope',
  supportsImageGeneration: true,
  create: async (settings) =>
    (await import('../../providers/modelscope/modelscopeProvider')).createModelscopeProvider(settings)
} as const satisfies ProviderExtensionConfig<ModelscopeProviderSettings, ProviderV3, 'modelscope'>)

export const DashScopeExtension = ProviderExtension.create({
  name: 'dashscope',
  aliases: ['bailian'] as const,
  supportsImageGeneration: true,
  create: async (settings) =>
    (await import('../../providers/dashscope/dashscopeProvider')).createDashScopeProvider(settings)
} as const satisfies ProviderExtensionConfig<DashScopeProviderSettings, ProviderV3, 'dashscope'>)

export const QwencloudExtension = ProviderExtension.create({
  name: 'qwencloud',
  supportsImageGeneration: true,
  create: async (settings) =>
    (await import('../../providers/dashscope/dashscopeProvider')).createDashScopeProvider(settings)
} as const satisfies ProviderExtensionConfig<DashScopeProviderSettings, ProviderV3, 'qwencloud'>)

export const TokenhubExtension = ProviderExtension.create({
  name: 'tokenhub',
  supportsImageGeneration: true,
  create: async (settings) =>
    (await import('../../providers/tokenhub/tokenhubProvider')).createTokenhubProvider(settings)
} as const satisfies ProviderExtensionConfig<TokenhubProviderSettings, ProviderV3, 'tokenhub'>)

export const portableCustomExtensions = [
  GatewayExtension,
  OllamaExtension,
  MinimaxExtension,
  MoonshotExtension,
  AiHubMixExtension,
  NewApiExtension,
  PpioExtension,
  DmxapiExtension,
  SiliconExtension,
  ZhipuExtension,
  OvmsExtension,
  ModelscopeExtension,
  DashScopeExtension,
  QwencloudExtension,
  TokenhubExtension
] as const
