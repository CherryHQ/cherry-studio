import { eq } from 'drizzle-orm'

import { application } from '@application'
import { type AgentContextItem, agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { loggerService } from '@logger'

const logger = loggerService.withContext('AgentPluginContext')

/** Prompt building waits at most this long for plugins. */
export const PLUGIN_CONTEXT_TIMEOUT_MS = 1500
const MAX_ITEM_CHARS = 4000

function resolveWorkspaceIdByPath(workspacePath: string): string | undefined {
  try {
    const db = application.getExisting('DbService')?.getDb()
    if (!db) return undefined
    const [row] = db
      .select({ id: agentWorkspaceTable.id })
      .from(agentWorkspaceTable)
      .where(eq(agentWorkspaceTable.path, workspacePath))
      .limit(1)
      .all()
    return row?.id
  } catch {
    return undefined
  }
}

function isValidAgentContextItem(item: unknown): item is AgentContextItem {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return false
  const rec = item as { id?: unknown; content?: unknown }
  return typeof rec.id === 'string' && rec.id.trim().length > 0 && typeof rec.content === 'string'
}

/** Workspace context contributed by plugins through `agentContextProviderHook`, as one prompt block. */
export async function collectAgentPluginContext(workspacePath: string): Promise<string | undefined> {
  // Absent only where no plugin host was started (tests, preboot); then no plugin can contribute.
  const registry = application.getExisting('PluginRegistryService')
  if (!registry) return undefined

  const workspaceId = resolveWorkspaceIdByPath(workspacePath)
  const cleanups: Array<() => void> = []

  let items: AgentContextItem[]
  try {
    items = await registry.getHooks().runCollector(
      agentContextProviderHook,
      { workspacePath },
      (pluginId, generation, signal) => {
        if (workspaceId && typeof registry.bindEntityScope === 'function') {
          try {
            const lease = registry.bindEntityScope(pluginId, 'workspace', workspaceId)
            const dispose = () => lease.dispose()
            signal?.addEventListener('abort', dispose, { once: true })
            cleanups.push(dispose)
          } catch {
            // Skip binding if the plugin was unregistered concurrently.
          }
        }
        return registry.makeHookContext(pluginId, generation, signal)
      },
      (pluginId, error) => logger.warn(`Agent context from plugin "${pluginId}" failed`, error as Error),
      {
        timeoutMs: PLUGIN_CONTEXT_TIMEOUT_MS,
        onTimeout: (pluginId) => logger.warn(`Agent context from plugin "${pluginId}" timed out`)
      }
    )
  } finally {
    for (const dispose of cleanups) {
      dispose()
    }
  }

  const sections = items
    .filter((item): item is AgentContextItem => isValidAgentContextItem(item) && item.content.trim().length > 0)
    .toSorted((a, b) => a.id.localeCompare(b.id))
    .map(
      (item) =>
        `<plugin_context id="${item.id.trim()}">\n${item.content.trim().slice(0, MAX_ITEM_CHARS)}\n</plugin_context>`
    )
  if (sections.length === 0) return undefined
  return ['## Workspace Context from Plugins', ...sections].join('\n\n')
}
