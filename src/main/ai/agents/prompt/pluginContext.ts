import { application } from '@application'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
import { loggerService } from '@logger'
import { clampSurrogateBoundary } from '@shared/utils/text'

const logger = loggerService.withContext('AgentPluginContext')

/** Prompt building waits at most this long for plugins. */
export const PLUGIN_CONTEXT_TIMEOUT_MS = 1500
const MAX_ITEM_CHARS = 4000

/** Workspace context contributed by plugins through `agentContextProviderHook`, as one prompt block. */
export async function collectAgentPluginContext(workspacePath: string): Promise<string | undefined> {
  // Absent only where no plugin host was started (tests, preboot); then no plugin can contribute.
  const registry = application.getExisting('PluginRegistryService')
  if (!registry) return undefined

  const items = await registry.collect(
    agentContextProviderHook,
    { workspacePath },
    (pluginId, error) => logger.warn(`Agent context from plugin "${pluginId}" failed`, error as Error),
    {
      timeoutMs: PLUGIN_CONTEXT_TIMEOUT_MS,
      onTimeout: (pluginId) => logger.warn(`Agent context from plugin "${pluginId}" timed out`)
    }
  )

  const sections = items
    .filter((item) => item.content.trim())
    .toSorted((a, b) => a.id.localeCompare(b.id))
    .map((item) => {
      const content = item.content.trim()
      return `<plugin_context id="${item.id}">\n${content.slice(0, clampSurrogateBoundary(content, MAX_ITEM_CHARS))}\n</plugin_context>`
    })
  if (sections.length === 0) return undefined
  return ['## Workspace Context from Plugins', ...sections].join('\n\n')
}
