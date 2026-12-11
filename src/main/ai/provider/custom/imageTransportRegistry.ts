import { createImageTransportRegistry, type ImageTransportRegistration } from '@cherrystudio/model-runtime/providers'

import { dmxapiUsesCustomTransport } from './dmxapi/dmxapiImageRouting'

const TRANSPORTS: Record<string, ImageTransportRegistration> = {
  ppio: {
    supports: () => true,
    poll: true,
    load: async (settings) => {
      const { buildPpioTransport } = await import('./ppio/ppioProvider')
      return buildPpioTransport(settings as Parameters<typeof buildPpioTransport>[0])
    }
  },
  dashscope: {
    supports: () => true,
    poll: true,
    cancel: true,
    load: async (settings) => {
      const { buildDashScopeTransport } = await import('./dashscope/dashscopeProvider')
      return buildDashScopeTransport(settings as Parameters<typeof buildDashScopeTransport>[0])
    }
  },
  qwencloud: {
    supports: () => true,
    poll: true,
    cancel: true,
    load: async (settings) => {
      const { buildDashScopeTransport } = await import('./dashscope/dashscopeProvider')
      return buildDashScopeTransport(settings as Parameters<typeof buildDashScopeTransport>[0])
    }
  },
  modelscope: {
    supports: () => true,
    poll: true,
    load: async (settings) => {
      const { buildModelscopeTransport } = await import('./modelscope/modelscopeProvider')
      return buildModelscopeTransport(settings as Parameters<typeof buildModelscopeTransport>[0])
    }
  },
  dmxapi: {
    supports: dmxapiUsesCustomTransport,
    load: async (settings) => {
      const { buildDmxapiTransport } = await import('./dmxapi/dmxapiProvider')
      return buildDmxapiTransport(settings as Parameters<typeof buildDmxapiTransport>[0])
    }
  },
  // ComfyUI stays Desktop-only while sharing the registry contract.
  comfyui: {
    supports: () => true,
    poll: true,
    cancel: true,
    load: async (settings) => {
      const { createComfyuiTransport } = await import('./comfyui/comfyuiTransport')
      return createComfyuiTransport(settings as Parameters<typeof createComfyuiTransport>[0])
    }
  },
  tokenhub: {
    supports: () => true,
    poll: true,
    load: async (settings) => {
      const { buildTokenhubTransport } = await import('./tokenhub/tokenhubProvider')
      return buildTokenhubTransport(settings as Parameters<typeof buildTokenhubTransport>[0])
    }
  }
}

const desktopRegistry = createImageTransportRegistry(TRANSPORTS)

export const { hasImageTransport, resolveImageTransport } = desktopRegistry
