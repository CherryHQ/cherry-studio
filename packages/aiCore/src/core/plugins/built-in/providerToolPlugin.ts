/**
 * 通用 provider 工具注入插件
 *
 * 查找 extensionRegistry 中声明的 toolFactory，
 * 将返回的 ToolFactoryPatch（tools / providerOptions）合并到 params。
 */

import { definePlugin } from '../'
import { mergeProviderOptions } from '../../options'
import { extensionRegistry } from '../../providers'
import type { ToolCapability } from '../../providers/types/toolFactory'

export const providerToolPlugin = (
  capability: ToolCapability,
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Dynamically resolved provider factories own distinct config types, including native callbacks; forward each value to its factory without claiming a shared schema.
  config: Record<string, unknown> = {}
) =>
  definePlugin({
    name: capability,
    enforce: 'pre',

    transformParams: async (params: any, context) => {
      const { providerId } = context

      const modelProvider =
        context.model && typeof context.model !== 'string' && 'provider' in context.model
          ? context.model.provider
          : undefined

      const resolved = await extensionRegistry.resolveToolCapability(providerId, capability, modelProvider)

      if (!resolved) return params

      const userConfig = config[providerId] ?? {}
      const patch = resolved.factory(resolved.provider)(userConfig)

      if (!patch.tools && !patch.providerOptions) return params

      const nextParams = { ...params }

      if (patch.tools) {
        nextParams.tools = { ...params.tools, ...patch.tools }
      }

      if (patch.providerOptions) {
        nextParams.providerOptions = mergeProviderOptions(params.providerOptions, patch.providerOptions)
      }

      return nextParams
    }
  })
