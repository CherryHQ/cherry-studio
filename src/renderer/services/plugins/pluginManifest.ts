import * as z from 'zod'

import {
  COMMAND_REPLACEMENT_SETTING,
  assertValidPluginId,
  PLUGIN_ID_PATTERN,
  PluginError,
  PluginErrorCode
} from '@cherrystudio/plugin-sdk'
import { defineExtensionPoint, type ExtensionPoint } from '@cherrystudio/plugin-sdk/ui'
import { agentRightPanelSlot, agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import { createPluginManifestSchema } from '@shared/utils/pluginManifest'

const pluginManifestSchema = createPluginManifestSchema(PLUGIN_ID_PATTERN)
export const pluginThemePoint = defineExtensionPoint<{ id: string; label: string; colors: Record<string, string> }>(
  'theme',
  { maxPerPlugin: 8 }
)
export function getPluginManifestJsonSchema() {
  return z.toJSONSchema(pluginManifestSchema)
}

export interface Extension<T = unknown> {
  point: ExtensionPoint<T>
  contribution: T
}

export function parseUiManifest(source: unknown) {
  const manifest = pluginManifestSchema.parse(source)
  const { id, execution, contributes } = manifest
  assertValidPluginId(id)
  if (
    execution !== 'trusted-worker' &&
    contributes.settings?.schema.some((field) => field.key === COMMAND_REPLACEMENT_SETTING)
  )
    throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Static plugins cannot request executable capabilities')
  const extensions: Extension[] = []
  function add<T>(point: ExtensionPoint<T>, contribution: T) {
    extensions.push({ point, contribution })
  }
  for (const panel of ('panels' in contributes ? contributes.panels : []) ?? []) {
    const panelId = `plugin.${id}.${panel.id}`
    add(agentRightPanelSlot, {
      id: panelId,
      view: panel.view,
      whenHidden: panel.view.mode === 'webview' ? (panel.view.whenHidden ?? 'close') : 'close',
      resolve: (scope) => ({
        instanceKey: JSON.stringify([panelId, scope.sessionId]),
        title: panel.title,
        readiness: 'ready'
      })
    })
  }
  for (const theme of contributes.themes ?? []) add(pluginThemePoint, { ...theme, id: `plugin.${id}.${theme.id}` })
  for (const view of ('workspaceOptions' in contributes ? contributes.workspaceOptions : []) ?? [])
    add(agentWorkspaceProvisionerOptionsSlot, { ...view, id: `plugin.${id}.${view.id}` })
  return {
    id,
    execution,
    settings: contributes.settings,
    i18n: { resources: contributes.i18n },
    extensions,
    actions: manifest.execution === 'trusted-worker' ? compileEntries(manifest.contributes, id) : undefined
  }
}

type TrustedManifest = Extract<z.output<typeof pluginManifestSchema>, { execution: 'trusted-worker' }>
function compileEntries(
  { commands = [], menus = [], submenus = [], keybindings = [] }: TrustedManifest['contributes'],
  pluginId: string
) {
  const withCondition = <T extends { command: string; when?: string }>(entry: T) => {
    const declaration = commands.find((def) => def.id === entry.command)
    if (!declaration) throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Undeclared command "${entry.command}"`)
    if (!declaration.when) return entry
    return { ...entry, when: entry.when ? `(${declaration.when}) && (${entry.when})` : declaration.when }
  }

  return {
    commands,
    menus: [
      ...menus.map(({ location, ...entry }) => ({
        location,
        descriptor: { type: 'command' as const, ...withCondition(entry) }
      })),
      ...submenus.map(({ location, submenu, ...entry }) => ({
        location,
        descriptor: { type: 'submenu' as const, submenu: `plugin.${pluginId}.${submenu}` as const, ...entry }
      }))
    ],
    keybindings: keybindings.map(withCondition)
  }
}
