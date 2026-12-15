import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { resolveCommandDisplayState, resolveCommandPresentationKeybinding } from '@renderer/utils/command'
import { isMac, platform } from '@renderer/utils/platform'
import type { MenuContribution, MenuLocation, ResolvedMenuModel, SupportedPlatform } from '@shared/types/command'
import {
  type CommandId,
  MENU_CONTRIBUTIONS,
  parseContextExpr,
  extractReferencedKeys,
  findCommandDefinition,
  findKeybindingRule,
  resolveMenu
} from '@shared/utils/command'

import { useCommandContextReader } from './useCommandContext'
import { useCommandRuntime, useCommandShortcutPreferences } from './useCommandRuntime'

export function useCommandMenuResolver(location: MenuLocation, active = true, native = false) {
  const { t } = useTranslation()
  const runtime = useCommandRuntime()
  const keys = useMemo(
    () =>
      (MENU_CONTRIBUTIONS as readonly MenuContribution<CommandId>[])
        .filter((item) => item.location === location)
        .flatMap((item) => [
          ...extractReferencedKeys(findCommandDefinition(item.command)?.enablement),
          ...extractReferencedKeys(item.when ? parseContextExpr(item.when) : undefined)
        ]),
    [location]
  )
  const context = useCommandContextReader(keys, active)
  const shortcutPreferences = useCommandShortcutPreferences(active || native)

  return useCallback(
    () =>
      resolveMenu({
        location,
        context,
        getCommandState: (command) => {
          const definition = findCommandDefinition(command)
          const rule = findKeybindingRule(command)
          const preference = rule ? shortcutPreferences[command] : undefined
          const keybinding = resolveCommandPresentationKeybinding(command, preference, {
            context,
            platform: platform as SupportedPlatform
          })
          const state = resolveCommandDisplayState(command, {
            definition,
            preference,
            context,
            hasHandler: runtime.hasHandler,
            translate: t,
            isMac,
            platform: platform as SupportedPlatform
          })

          return {
            ...state,
            accelerator: keybinding?.accelerator
          }
        }
      }),
    [context, location, runtime, shortcutPreferences, t]
  )
}

export function useResolvedCommandMenu(location: MenuLocation): ResolvedMenuModel<CommandId> {
  return useCommandMenuResolver(location)()
}
