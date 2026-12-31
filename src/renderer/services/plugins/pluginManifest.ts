import { COMMAND_REPLACEMENT_SETTING, assertValidPluginId, PLUGIN_ID_PATTERN } from '@cherrystudio/plugin-sdk'
import type { ExtensionPoint, PluginExtension } from '@renderer/types/plugin'
import { agentRightPanelSlot, agentWorkspaceProvisionerOptionsSlot } from '@renderer/utils/agentPluginSlots'
import { defineExtensionPoint } from '@renderer/utils/pluginUi'
import { createPluginManifestSchema } from '@shared/utils/pluginManifest'

const pluginManifestSchema = createPluginManifestSchema(PLUGIN_ID_PATTERN, COMMAND_REPLACEMENT_SETTING)
export const pluginThemePoint = defineExtensionPoint<{ id: string; label: string; colors: Record<string, string> }>(
  'theme',
  { maxPerPlugin: 8 }
)

export function parseUiManifest(source: unknown) {
  const manifest = pluginManifestSchema.parse(source)
  const { id, execution, contributes } = manifest
  assertValidPluginId(id)
  const extensions: PluginExtension[] = []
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
    extensions
  }
}
