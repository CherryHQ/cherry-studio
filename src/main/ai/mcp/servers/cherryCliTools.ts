import type { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { application } from '@application'
import { modelOutputToMcpResult } from '@main/ai/mcp/toolResult'
import { cliMcp } from '@main/services/plugins/builtin/cliManager/plugin'
import { cliPlugin, assertPluginEnabled } from '@main/services/plugins/builtinAgentPlugins'
import { CODE_CLI_TOOL_PRESET_BY_EXECUTABLE } from '@shared/data/presets/codeCliTools'

export const [CLI_LIST_TOOL_NAME, CLI_SEARCH_TOOL_NAME, CLI_INSTALL_TOOL_NAME] = cliMcp.tools

const cliSearchInputSchema = z
  .object({
    query: z.string().trim().min(1).max(200).describe('Executable name to search in the mise registry.')
  })
  .strict()

const cliInstallInputSchema = z
  .object({
    name: z.string().trim().min(1).max(100).describe('Exact executable name placed on PATH.'),
    tool: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe('Exact mise tool recipe, for example npm:@scope/package, pipx:package, or github:owner/repo.'),
    requestedVersion: z.string().trim().min(1).max(200).optional()
  })
  .strict()

async function listCliInventory(signal?: AbortSignal) {
  const manager = application.get('BinaryManager')
  const inventory = await manager.getToolInventory(signal)
  const names = inventory.filter((entry) => CODE_CLI_TOOL_PRESET_BY_EXECUTABLE[entry.name]).map((entry) => entry.name)
  if (!names.length) return inventory
  const snapshots = await manager.getToolSnapshots(names)
  signal?.throwIfAborted()
  return inventory.map((entry) => {
    const availability = snapshots[entry.name]?.availability
    return availability?.source === 'system' ? { ...entry, status: 'ready' as const, version: undefined } : entry
  })
}

export function registerCliTools(server: McpServer): void {
  server.registerTool(
    CLI_LIST_TOOL_NAME,
    {
      title: 'List CLI tools',
      description: 'List bundled, managed and system-installed Code CLIs with their runnable availability.',
      inputSchema: z.strictObject({})
    },
    async (_args, ctx) => {
      assertPluginEnabled(cliPlugin)
      return modelOutputToMcpResult({
        type: 'json',
        value: { tools: await listCliInventory(ctx.mcpReq.signal) }
      })
    }
  )

  server.registerTool(
    CLI_SEARCH_TOOL_NAME,
    {
      title: 'Search CLI tools',
      description:
        'Search the mise registry for a CLI. Returns name and tool fields for cli_install; never guess the executable.',
      inputSchema: cliSearchInputSchema
    },
    async ({ query }) => {
      assertPluginEnabled(cliPlugin)
      return modelOutputToMcpResult({
        type: 'json',
        value: await application.get('BinaryManager').searchRegistry(query)
      })
    }
  )

  server.registerTool(
    CLI_INSTALL_TOOL_NAME,
    {
      title: 'Install CLI tool',
      description:
        "Install a CLI using its supported installation method. Code CLI presets install globally; other tools use Cherry's mise environment. Requires user approval.",
      inputSchema: cliInstallInputSchema
    },
    async (definition, ctx) => {
      assertPluginEnabled(cliPlugin)
      const signal = ctx.mcpReq.signal
      const binaryManager = application.get('BinaryManager')
      const existing = (await binaryManager.getToolInventory(signal)).find((entry) => entry.name === definition.name)

      assertPluginEnabled(cliPlugin)
      if (existing?.recipe === definition.tool) {
        const request = {
          name: definition.name,
          ...(definition.requestedVersion ? { targetVersion: definition.requestedVersion } : {})
        }
        if (CODE_CLI_TOOL_PRESET_BY_EXECUTABLE[definition.name]) {
          await application.get('CodeCliService').installCli(request)
        } else {
          await binaryManager.installByName(request)
        }
      } else {
        await binaryManager.addCustomTool({
          name: definition.name,
          tool: definition.tool,
          ...(definition.requestedVersion ? { requestedVersion: definition.requestedVersion } : {})
        })
      }

      const installed = (await listCliInventory(signal)).find((entry) => entry.name === definition.name)
      const result = modelOutputToMcpResult({ type: 'json', value: { tool: installed } })
      return installed?.status === 'ready' ? result : { ...result, isError: true }
    }
  )
}
