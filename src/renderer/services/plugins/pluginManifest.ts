import * as z from 'zod'

import {
  COMMAND_REPLACEMENT_SETTING,
  assertValidPluginId,
  PLUGIN_ID_PATTERN,
  PluginError,
  PluginErrorCode
} from '@cherrystudio/plugin-sdk'
import { defineExtensionPoint, type MenuId, type UiPluginModule, type CommandTarget } from '@cherrystudio/plugin-sdk/ui'
import { agentRightPanelSlot, agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import { createPluginManifestSchema } from '@shared/utils/pluginManifest'

const validated = new WeakSet<UiPluginModule>()
export function isValidatedManifest(module: UiPluginModule) {
  return validated.has(module)
}
const pluginManifestSchema = createPluginManifestSchema(PLUGIN_ID_PATTERN)
export const pluginThemePoint = defineExtensionPoint<{ id: string; label: string; colors: Record<string, string> }>(
  'theme',
  { maxPerPlugin: 8 }
)
export function getPluginManifestJsonSchema() {
  return z.toJSONSchema(pluginManifestSchema)
}

export type Activate = (
  event: string
) => Promise<{ run(command: string, target: CommandTarget, args?: unknown): Promise<void>; dispose(): void }>

/** The host supplies an approved loader, never a path or executable from the manifest. */
export function loadPluginManifest(source: unknown, activate?: Activate): UiPluginModule {
  const manifest = pluginManifestSchema.parse(source)
  const { id: pluginId, contributes } = manifest
  assertValidPluginId(pluginId)
  if (
    manifest.execution !== 'trusted-worker' &&
    (activate || contributes.settings?.schema.some((field) => field.key === COMMAND_REPLACEMENT_SETTING))
  )
    throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Static plugins cannot request executable capabilities')
  if (manifest.execution === 'trusted-worker' && manifest.contributes.commands?.length && !activate)
    throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Missing trusted loader')
  const module: UiPluginModule = {
    execution: manifest.execution,
    id: pluginId,
    settings: contributes.settings,
    i18n: { resources: contributes.i18n },
    setup(ctx) {
      for (const panel of ('panels' in contributes ? contributes.panels : []) ?? []) {
        const id = `plugin.${pluginId}.${panel.id}`
        ctx.contribute(agentRightPanelSlot, {
          id,
          view: panel.view,
          whenHidden: panel.view.mode === 'webview' ? (panel.view.whenHidden ?? 'close') : 'close',
          resolve: (scope) => ({
            instanceKey: JSON.stringify([id, scope.sessionId]),
            title: panel.title,
            readiness: 'ready'
          })
        })
      }
      for (const theme of contributes.themes ?? []) {
        ctx.contribute(pluginThemePoint, { ...theme, id: `plugin.${pluginId}.${theme.id}` })
      }
      for (const view of ('workspaceOptions' in contributes ? contributes.workspaceOptions : []) ?? []) {
        ctx.contribute(agentWorkspaceProvisionerOptionsSlot, { ...view, id: `plugin.${pluginId}.${view.id}` })
      }
      if (manifest.execution !== 'trusted-worker') return
      const { commands = [], menus = [], submenus = [], keybindings = [] } = manifest.contributes
      let activation: ReturnType<Activate> | undefined
      let disposed = false
      ctx.onDispose(() => {
        disposed = true
        void activation?.then(
          (worker) => worker.dispose(),
          () => {}
        )
      })
      const withCondition = <T extends { command: string; when?: string }>(entry: T) => {
        const declaration = commands.find((def) => def.id === entry.command)
        if (!declaration)
          throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Undeclared command "${entry.command}"`)
        if (!declaration.when) return entry
        return { ...entry, when: entry.when ? `(${declaration.when}) && (${entry.when})` : declaration.when }
      }
      for (const command of commands) {
        ctx.commands.register({
          ...command,
          async activate(event) {
            if (disposed || !activate) throw new PluginError(PluginErrorCode.UNAVAILABLE)
            activation ??= activate(event).catch((error) => {
              activation = undefined
              throw error
            })
            await activation
          },
          async run(target, args) {
            const worker = await activation
            if (!worker || disposed) throw new PluginError(PluginErrorCode.UNAVAILABLE)
            await worker.run(command.id, target, args)
          }
        })
      }
      for (const { location, ...entry } of menus)
        ctx.menus.register(location as MenuId, { type: 'command', ...withCondition(entry) })
      for (const { location, submenu, ...entry } of submenus)
        ctx.menus.register(location as MenuId, { type: 'submenu', submenu: `plugin.${pluginId}.${submenu}`, ...entry })
      for (const rule of keybindings) ctx.keybindings.register(withCondition(rule))
    }
  }
  validated.add(module)
  return Object.freeze(module)
}
