import type { JSONObject, JSONValue } from '@ai-sdk/provider'
import type { ImageModel, LanguageModel } from 'ai'

import type { ExtensionRegistry } from '../extensions/ExtensionRegistry'
import type { ProviderId } from '../extensions/types'
import type { AiPlugin, AiRequestContext } from './types'

export function createContext<T extends ProviderId, TParams = unknown, TResult = unknown>(
  providerId: T,
  model: LanguageModel | ImageModel,
  originalParams: TParams,
  extensionRegistry?: Pick<ExtensionRegistry, 'resolveToolCapability'>
): AiRequestContext<TParams, TResult> {
  return {
    providerId,
    model,
    originalParams,
    metadata: {},
    startTime: Date.now(),
    requestId: `${providerId}-${typeof model === 'string' ? model : model?.modelId}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    isRecursiveCall: false,
    recursiveDepth: 0,
    maxRecursiveDepth: 10,
    extensions: new Map<string, JSONValue>(),
    middlewares: [],
    extensionRegistry,
    recursiveCall: () => Promise.resolve(null as any)
  }
}

export function definePlugin<TParams, TResult>(plugin: AiPlugin<TParams, TResult>): AiPlugin<TParams, TResult>
export function definePlugin(plugin: AiPlugin): AiPlugin
export function definePlugin<T extends (...args: any[]) => AiPlugin>(pluginFactory: T): T
export function definePlugin(plugin: AiPlugin | ((...args: any[]) => AiPlugin)) {
  return plugin
}

export type { JSONObject }
