import { application } from '@application'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
import { loggerService } from '@logger'

const logger = loggerService.withContext('AgentPluginContext')

/** Prompt building waits at most this long for plugins. */
export const PLUGIN_CONTEXT_TIMEOUT_MS = 1500
const MAX_ITEM_CHARS = 4000

/** Workspace context contributed by plugins through `agentContextProviderHook`, as one prompt block. */
export async function collectAgentPluginContext(workspacePath: string): Promise<string | undefined> {
  // Absent only where no plugin host was started (tests, preboot); then no plugin can contribute.
  const registry = application.getExisting('PluginRegistryService')
  if (!registry) return undefined

  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(null)
    }, PLUGIN_CONTEXT_TIMEOUT_MS)
  })
  const items = await Promise.race([
    registry.getHooks().runCollector(
      agentContextProviderHook,
      { workspacePath },
      (pluginId, generation) => registry.makeHookContext(pluginId, generation, controller.signal),
      (pluginId, error) => logger.warn(`Agent context from plugin "${pluginId}" failed`, error as Error)
    ),
    timedOut
  ]).finally(() => clearTimeout(timer))
  if (!items) {
    logger.warn('Agent context from plugins timed out')
    return undefined
  }

  const sections = items
    .filter((item) => item.content.trim())
    .toSorted((a, b) => a.id.localeCompare(b.id))
    .map(
      (item) => `<plugin_context id="${item.id}">\n${item.content.trim().slice(0, MAX_ITEM_CHARS)}\n</plugin_context>`
    )
  if (sections.length === 0) return undefined
  return ['## Workspace Context from Plugins', ...sections].join('\n\n')
}
