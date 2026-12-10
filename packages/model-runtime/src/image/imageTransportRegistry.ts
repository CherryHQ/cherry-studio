import { dmxapiUsesCustomTransport } from './dmxapiImageRouting'
import type { ImageGenerationTransport } from './imageGenerationModel'

export interface ImageTransportRegistration {
  supports: (modelId: string) => boolean
  load: (providerSettings: unknown) => Promise<ImageGenerationTransport>
  poll?: boolean
  cancel?: boolean
}

export interface ImageTransportRegistry {
  hasImageTransport: (providerId: string, modelId: string) => boolean
  resolveImageTransport: (
    aiSdkProviderId: string,
    modelId: string,
    providerSettings: unknown
  ) => ImageGenerationTransport | null
}

function createLazyTransport(
  registration: ImageTransportRegistration,
  providerSettings: unknown
): ImageGenerationTransport {
  let transportPromise: Promise<ImageGenerationTransport> | undefined
  const load = () => (transportPromise ??= registration.load(providerSettings))

  return {
    submit: async (input) => (await load()).submit(input),
    ...(registration.poll && {
      poll: async (...args: Parameters<NonNullable<ImageGenerationTransport['poll']>>) => {
        const transport = await load()
        if (!transport.poll) throw new Error('Image transport does not implement polling')
        return transport.poll(...args)
      }
    }),
    ...(registration.cancel && {
      cancel: async (taskId: string) => {
        await (await load()).cancel?.(taskId)
      }
    })
  }
}

export function createImageTransportRegistry(
  registrations: Record<string, ImageTransportRegistration>
): ImageTransportRegistry {
  return {
    hasImageTransport(providerId: string, modelId: string): boolean {
      return registrations[providerId]?.supports(modelId) ?? false
    },
    resolveImageTransport(
      aiSdkProviderId: string,
      modelId: string,
      providerSettings: unknown
    ): ImageGenerationTransport | null {
      const registration = registrations[aiSdkProviderId]
      return registration?.supports(modelId) ? createLazyTransport(registration, providerSettings) : null
    }
  }
}

export function createCoreImageTransports(): Record<string, ImageTransportRegistration> {
  return {
    ppio: {
      supports: () => true,
      poll: true,
      load: async (settings) => {
        const { buildPpioTransport } = await import('../providers/ppioProvider')
        return buildPpioTransport(settings as Parameters<typeof buildPpioTransport>[0])
      }
    },
    dashscope: {
      supports: () => true,
      poll: true,
      cancel: true,
      load: async (settings) => {
        const { buildDashScopeTransport } = await import('../providers/dashscopeProvider')
        return buildDashScopeTransport(settings as Parameters<typeof buildDashScopeTransport>[0])
      }
    },
    qwencloud: {
      supports: () => true,
      poll: true,
      cancel: true,
      load: async (settings) => {
        const { buildDashScopeTransport } = await import('../providers/dashscopeProvider')
        return buildDashScopeTransport(settings as Parameters<typeof buildDashScopeTransport>[0])
      }
    },
    modelscope: {
      supports: () => true,
      poll: true,
      load: async (settings) => {
        const { buildModelscopeTransport } = await import('../providers/modelscopeProvider')
        return buildModelscopeTransport(settings as Parameters<typeof buildModelscopeTransport>[0])
      }
    },
    dmxapi: {
      supports: dmxapiUsesCustomTransport,
      load: async (settings) => {
        const { buildDmxapiTransport } = await import('../providers/dmxapiProvider')
        return buildDmxapiTransport(settings as Parameters<typeof buildDmxapiTransport>[0])
      }
    },
    tokenhub: {
      supports: () => true,
      poll: true,
      load: async (settings) => {
        const { buildTokenhubTransport } = await import('../providers/tokenhubProvider')
        return buildTokenhubTransport(settings as Parameters<typeof buildTokenhubTransport>[0])
      }
    }
  }
}

const coreRegistry = createImageTransportRegistry(createCoreImageTransports())

export const { hasImageTransport, resolveImageTransport } = coreRegistry
