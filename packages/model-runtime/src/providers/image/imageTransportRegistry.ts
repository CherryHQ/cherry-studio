import { buildDashScopeTransport } from '../dashscope/dashscopeProvider'
import { dmxapiUsesCustomTransport } from '../dmxapi/dmxapiImageRouting'
import { buildDmxapiTransport } from '../dmxapi/dmxapiProvider'
import { buildModelscopeTransport } from '../modelscope/modelscopeProvider'
import { buildPpioTransport } from '../ppio/ppioProvider'
import { buildTokenhubTransport } from '../tokenhub/tokenhubProvider'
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
      return Object.hasOwn(registrations, providerId) ? registrations[providerId].supports(modelId) : false
    },
    resolveImageTransport(
      aiSdkProviderId: string,
      modelId: string,
      providerSettings: unknown
    ): ImageGenerationTransport | null {
      const registration = Object.hasOwn(registrations, aiSdkProviderId) ? registrations[aiSdkProviderId] : undefined
      return registration?.supports(modelId) ? createLazyTransport(registration, providerSettings) : null
    }
  }
}

export function createCoreImageTransports(): Record<string, ImageTransportRegistration> {
  return {
    ppio: {
      supports: () => true,
      poll: true,
      load: async (settings) => buildPpioTransport(settings as Parameters<typeof buildPpioTransport>[0])
    },
    dashscope: {
      supports: () => true,
      poll: true,
      cancel: true,
      load: async (settings) => buildDashScopeTransport(settings as Parameters<typeof buildDashScopeTransport>[0])
    },
    qwencloud: {
      supports: () => true,
      poll: true,
      cancel: true,
      load: async (settings) => buildDashScopeTransport(settings as Parameters<typeof buildDashScopeTransport>[0])
    },
    modelscope: {
      supports: () => true,
      poll: true,
      load: async (settings) => buildModelscopeTransport(settings as Parameters<typeof buildModelscopeTransport>[0])
    },
    dmxapi: {
      supports: dmxapiUsesCustomTransport,
      load: async (settings) => buildDmxapiTransport(settings as Parameters<typeof buildDmxapiTransport>[0])
    },
    tokenhub: {
      supports: () => true,
      poll: true,
      load: async (settings) => buildTokenhubTransport(settings as Parameters<typeof buildTokenhubTransport>[0])
    }
  }
}

const coreRegistry = createImageTransportRegistry(createCoreImageTransports())

export const { hasImageTransport, resolveImageTransport } = coreRegistry
