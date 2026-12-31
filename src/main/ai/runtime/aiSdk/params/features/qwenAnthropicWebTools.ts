import * as z from 'zod'

import { createQwenAnthropicWebToolsMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { definePlugin, type StreamTextParams, type StreamTextResult } from '@cherrystudio/model-runtime/runtime'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { matchesPreset } from '@shared/utils/provider'

import type { RequestFeature } from '../feature'

export { createQwenAnthropicWebToolsMiddleware }

const webFetchInputSchema = z.union([
  z.object({ url: z.string() }),
  z.object({ urls: z.array(z.string()).min(1), goal: z.string().optional() })
])

export const qwenAnthropicWebToolsFeature: RequestFeature = {
  name: 'qwen-anthropic-web-tools',
  applies: (scope) =>
    scope.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
    (matchesPreset(scope.provider, 'dashscope') || matchesPreset(scope.provider, 'qwencloud')),
  contributeModelAdapters: () => [
    definePlugin<StreamTextParams, StreamTextResult>({
      name: 'qwen-anthropic-web-tools',
      enforce: 'pre',
      transformParams: (params) => ({
        ...params,
        tools:
          params.tools &&
          Object.fromEntries(
            Object.entries(params.tools).map(([name, tool]) => [
              name,
              // Qwen returns urls + goal; preserve that input instead of triggering an AI repair for a finished server tool.
              tool.type === 'provider' && /^anthropic\.web_fetch_\d+$/.test(tool.id)
                ? { ...tool, inputSchema: webFetchInputSchema }
                : tool
            ])
          )
      }),
      configureContext: (context) => {
        context.middlewares ??= []
        context.middlewares.push(createQwenAnthropicWebToolsMiddleware())
      }
    })
  ]
}
