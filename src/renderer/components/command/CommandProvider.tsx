import { type ReactNode, useEffect, useMemo, useRef } from 'react'

import { KeyboardLayerProvider } from '@cherrystudio/ui'
import { useMultiplePreferences, usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import {
  type CommandHandlerOptions,
  CommandMenuPresentationModeContext,
  CommandRuntimeContext,
  type CommandRuntime,
  runCommandHandler,
  type CommandSharedPreferences,
  CommandSharedPreferencesContext,
  useCommandContextStore,
  CommandFocusHostContext,
  CommandFocusRegistry,
  CommandFocusScopeContext,
  CommandFocusScopeState,
  findScopeHandler,
  readScopeContext,
  readRegisteredHandler
} from '@renderer/hooks/command'
import { commandService, windowContributions } from '@renderer/services/command'
import { platform } from '@renderer/utils/platform'
import type { ContextReader, SupportedPlatform } from '@shared/types/command'
import { type CommandId, REGISTERED_KEYBINDINGS, resolveKeybinding } from '@shared/utils/command'
import { getShortcutBindingFromKeyboardEvent } from '@shared/utils/shortcut'

import { CommandKeyboardLayer } from './CommandFocusScope'

const logger = loggerService.withContext('CommandProvider')

type KeyboardAction = Pick<CommandHandlerOptions, 'shouldHandleKeyEvent'> & { run: () => void }

function isEditableEvent(event: KeyboardEvent): boolean {
  for (const node of event.composedPath()) {
    if (!(node instanceof HTMLElement)) continue
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName)) return true
    const editable = node.getAttribute('contenteditable')
    if (editable === 'false') return false
    if (node.isContentEditable || editable === '' || editable === 'true' || editable === 'plaintext-only') return true
  }
  return false
}

const shortcutPreferenceKeys = Object.fromEntries(
  REGISTERED_KEYBINDINGS.map((rule) => [rule.command, rule.preferenceKey])
) as Record<CommandId, (typeof REGISTERED_KEYBINDINGS)[number]['preferenceKey']>

export function CommandProvider({ children }: { children: ReactNode }) {
  const contextSnapshot = useCommandContextStore().get
  const [shortcutPreferences] = useMultiplePreferences(shortcutPreferenceKeys)
  const [menuPresentationMode] = usePreference('menu.presentation_mode')
  const stateRef = useRef({ context: contextSnapshot, shortcutPreferences })
  stateRef.current = { context: contextSnapshot, shortcutPreferences }

  const host = useMemo(() => {
    const rootScope = new CommandFocusScopeState(null, { element: () => null, active: () => true, context: () => ({}) })
    const registry = new CommandFocusRegistry()
    const forScope = (scope: CommandFocusScopeState): CommandRuntime => ({
      registerHandler: (command, handler, options) => scope.registerHandler(command, handler, options),
      hasHandler: (command) => Boolean(findScopeHandler(scope, command)),
      execute: (command, args) => {
        const entry = findScopeHandler(scope, command)
        if (entry) runCommandHandler(command, readRegisteredHandler(entry), args)
        else logger.warn(`No renderer command handler registered: ${command}`)
      }
    })
    return { rootScope, registry, forScope }
  }, [])
  const runtime = useMemo(() => host.forScope(host.rootScope), [host])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      const editable = isEditableEvent(event)
      if (!(event.ctrlKey || event.metaKey || event.altKey) && editable) return
      const scope = host.registry.resolve(event, host.rootScope)
      const base = readScopeContext(scope, stateRef.current.context)
      const context: ContextReader = (key) =>
        key === 'input.focused' ? editable : typeof base === 'function' ? base(key) : undefined
      const candidate = resolveKeybinding(
        windowContributions.snapshot.bindings,
        {
          scope: 'renderer',
          binding: getShortcutBindingFromKeyboardEvent(event, platform as SupportedPlatform),
          preferences: stateRef.current.shortcutPreferences,
          context,
          platform: platform as SupportedPlatform
        },
        (rule): KeyboardAction | undefined => {
          if ('preferenceKey' in rule) {
            const id = rule.command
            const entry = findScopeHandler(scope, id)
            if (!entry) return undefined
            const handler = readRegisteredHandler(entry)
            return {
              run: () => runCommandHandler(id, handler),
              shouldHandleKeyEvent: entry.options.shouldHandleKeyEvent
            }
          }
          const id = rule.command
          for (let current: CommandFocusScopeState | null = scope; current; current = current.parent) {
            if (current.options.boundary || !current.isActive()) return undefined
          }
          if (!commandService.has(id)) return undefined
          return {
            run: () => {
              void commandService
                .execute(id)
                .catch((error: unknown) => logger.error('Plugin shortcut failed', error as Error))
            }
          }
        }
      )
      if (!candidate || candidate.shouldHandleKeyEvent?.(event) === false) return
      event.preventDefault()
      candidate.run()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [host])

  const sharedPreferences = useMemo<CommandSharedPreferences>(
    () => ({ shortcutPreferences, menuPresentationMode }),
    [shortcutPreferences, menuPresentationMode]
  )
  return (
    <CommandFocusHostContext value={host}>
      <CommandFocusScopeContext value={host.rootScope}>
        <CommandRuntimeContext value={runtime}>
          <CommandMenuPresentationModeContext value={menuPresentationMode}>
            <CommandSharedPreferencesContext value={sharedPreferences}>
              <KeyboardLayerProvider adapter={CommandKeyboardLayer}>{children}</KeyboardLayerProvider>
            </CommandSharedPreferencesContext>
          </CommandMenuPresentationModeContext>
        </CommandRuntimeContext>
      </CommandFocusScopeContext>
    </CommandFocusHostContext>
  )
}
