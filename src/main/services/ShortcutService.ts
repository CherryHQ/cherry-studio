import type { BrowserWindow, WebContents } from 'electron'
import { globalShortcut } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { isMac } from '@main/core/platform'
import { WindowType } from '@main/core/window/types'
import type { PreferenceKeyType, PreferenceShortcutType } from '@shared/data/preference/preferenceTypes'
import { IpcChannel } from '@shared/IpcChannel'
import type {
  CommandShortcutPreferenceKey,
  ContextReader,
  ContextValue,
  SupportedPlatform
} from '@shared/types/command'
import type { ShortcutPreferenceKey } from '@shared/types/shortcut'
import {
  collectContextKeys,
  type CommandId,
  commandShortcutPreferenceKey,
  evaluateContextExpr,
  findCommandDefinition,
  matchesCommandShortcutPreference,
  REGISTERED_KEYBINDINGS,
  resolveCommandByKeybinding,
  resolveCommandKeybinding
} from '@shared/utils/command'
import { getShortcutBindingFromKeyboardEvent } from '@shared/utils/shortcut'
import { FILE_PREVIEW_FRAME_NAME_PREFIX } from '@shared/utils/webviewKey'

const logger = loggerService.withContext('ShortcutService')
type ShortcutHandler = (window?: BrowserWindow) => void
type RegisteredShortcut = {
  key: CommandShortcutPreferenceKey<CommandId>
  handler: ShortcutHandler
  window: BrowserWindow
}

const mainKeybindings = REGISTERED_KEYBINDINGS.filter((rule) => rule.scope !== 'renderer')

const relevantKeybindings = mainKeybindings.filter(
  (rule) =>
    !(isMac && rule.command === 'app.settings.open') &&
    // The native app menu owns the window-close accelerator on macOS.
    rule.command !== 'app.window.close' &&
    (!rule.supportedPlatforms || rule.supportedPlatforms.includes(process.platform as SupportedPlatform))
)

const globalKeybindings = relevantKeybindings.filter((rule) => rule.global)
const localKeybindings = relevantKeybindings.filter((rule) => !rule.global)
const localCommands = new Set(localKeybindings.map((rule) => rule.command))
const previewFrameCommands = [
  'tab.close',
  'preview.tab.close',
  'preview.tab.close_others',
  'preview.tab.close_all'
] as const

const contextKeys = Array.from(
  new Set(
    globalKeybindings.flatMap((rule) => {
      const command = findCommandDefinition(rule.command)
      return [...collectContextKeys(command?.enablement), ...collectContextKeys(rule.when)].filter(
        (key) => key !== 'platform'
      )
    })
  )
)

const toContextValue = (value: unknown): ContextValue => {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value == null
    ? value
    : undefined
}

@Injectable('ShortcutService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['MainWindowService', 'CommandService', 'WindowManager'])
export class ShortcutService extends BaseService {
  private mainWindow: BrowserWindow | null = null
  private handlers = new Map<CommandId, ShortcutHandler>()
  private registeredWindows = new Set<BrowserWindow>()
  private guestInputCleanups = new Map<WebContents, () => void>()
  private conflictedKeys = new Set<CommandShortcutPreferenceKey<CommandId>>()
  private registeredAccelerators = new Map<string, RegisteredShortcut>()

  protected async onInit() {
    this.registerBuiltInHandlers()
    this.subscribeToPreferenceChanges()
    this.registerDisposable(() => {
      for (const cleanup of [...this.guestInputCleanups.values()]) {
        cleanup()
      }
    })

    const windowService = application.get('MainWindowService')
    this.registerDisposable(windowService.onMainWindowCreated((window) => this.registerForWindow(window)))
  }

  protected async onStop() {
    this.unregisterAll()
    this.resetRuntimeState()
  }

  private registerBuiltInHandlers(): void {
    for (const rule of mainKeybindings) {
      this.handlers.set(rule.command, (window) => {
        application.get('CommandService').execute(rule.command, window)
      })
    }
  }

  private subscribeToPreferenceChanges(): void {
    const preferenceService = application.get('PreferenceService')
    for (const rule of globalKeybindings) {
      this.registerDisposable(
        preferenceService.subscribeChange(rule.preferenceKey, () => {
          logger.debug(`Shortcut preference changed: ${rule.preferenceKey}`)
          this.reregisterShortcuts()
        })
      )
    }

    for (const key of contextKeys) {
      this.registerDisposable(
        preferenceService.subscribeChange(key as PreferenceKeyType, () => {
          logger.debug(`Shortcut dependency changed: ${key}`)
          this.reregisterShortcuts()
        })
      )
    }
  }

  private registerForWindow(window: BrowserWindow): void {
    this.mainWindow = window

    if (!this.registeredWindows.has(window)) {
      this.registeredWindows.add(window)

      const onBeforeInput = (event: Electron.Event, input: Electron.Input) => {
        if (input.type !== 'keyDown' || input.isComposing) return

        const preferenceService = application.get('PreferenceService')
        const context: ContextReader = (key) => {
          if (key === 'platform') return process.platform
          return toContextValue(preferenceService.get(key as PreferenceKeyType))
        }
        const preferences = Object.fromEntries(
          localKeybindings.map((rule) => [rule.command, preferenceService.get(rule.preferenceKey)])
        ) as Partial<Record<CommandId, PreferenceShortcutType>>
        const command = resolveCommandByKeybinding({
          binding: getShortcutBindingFromKeyboardEvent(
            {
              key: input.key,
              code: input.code,
              ctrlKey: input.control,
              metaKey: input.meta,
              altKey: input.alt,
              shiftKey: input.shift
            },
            process.platform as SupportedPlatform
          ),
          preferences,
          context,
          platform: process.platform as SupportedPlatform,
          scope: 'main',
          canExecuteCommand: (candidate) => localCommands.has(candidate) && this.handlers.has(candidate)
        })

        if (!command) return

        event.preventDefault()
        this.handlers.get(command)?.(window)
        return true
      }
      const onClosed = () => {
        this.registeredWindows.delete(window)
        if (this.mainWindow === window) {
          this.mainWindow = null
        }
      }
      const { webContents } = window
      const onHostBeforeInput = (event: Electron.Event, input: Electron.Input) => {
        if (onBeforeInput(event, input)) return
        if (input.type !== 'keyDown' || input.isComposing || webContents.isDevToolsFocused()) return

        const { focusedFrame, mainFrame } = webContents
        if (!focusedFrame || focusedFrame === mainFrame) return
        let topChild = focusedFrame
        while (topChild.parent && topChild.parent !== mainFrame) topChild = topChild.parent
        if (topChild.parent !== mainFrame || !topChild.name.startsWith(FILE_PREVIEW_FRAME_NAME_PREFIX)) return

        const payload = {
          frameName: topChild.name,
          key: input.key,
          code: input.code,
          ctrlKey: input.control,
          metaKey: input.meta,
          altKey: input.alt,
          shiftKey: input.shift,
          repeat: input.isAutoRepeat
        }
        const platform = process.platform as SupportedPlatform
        const binding = getShortcutBindingFromKeyboardEvent(payload, platform)
        const preferenceService = application.get('PreferenceService')
        if (
          !previewFrameCommands.some((command) =>
            matchesCommandShortcutPreference(
              command,
              binding,
              preferenceService.get(commandShortcutPreferenceKey(command)),
              platform
            )
          )
        )
          return

        const windowId = application.get('WindowManager').getWindowId(window)
        if (!windowId) return
        event.preventDefault()
        application.get('IpcApiService').send(windowId, 'file.preview_frame_keydown', payload)
      }
      const onDidAttachWebview = (_event: Electron.Event, guestContents: WebContents) => {
        const cleanup = () => {
          guestContents.off('before-input-event', onBeforeInput)
          guestContents.off('destroyed', cleanup)
          this.guestInputCleanups.delete(guestContents)
        }

        guestContents.on('before-input-event', onBeforeInput)
        guestContents.once('destroyed', cleanup)
        this.guestInputCleanups.set(guestContents, cleanup)
      }

      webContents.on('before-input-event', onHostBeforeInput)
      webContents.on('did-attach-webview', onDidAttachWebview)
      window.once('closed', onClosed)
      this.registerDisposable(() => webContents.off('before-input-event', onHostBeforeInput))
      this.registerDisposable(() => webContents.off('did-attach-webview', onDidAttachWebview))
      this.registerDisposable(() => window.off('closed', onClosed))
    }

    if (!window.isDestroyed()) {
      this.registerGlobalShortcuts(window)
    }
  }

  private registerGlobalShortcuts(window: BrowserWindow): void {
    if (window.isDestroyed()) return

    const preferenceService = application.get('PreferenceService')

    // Build the desired set of accelerators
    const desired = new Map<string, RegisteredShortcut>()
    const context: ContextReader = (key) => {
      if (key === 'platform') {
        return process.platform
      }
      return toContextValue(preferenceService.get(key as PreferenceKeyType))
    }

    for (const rule of globalKeybindings) {
      const command = findCommandDefinition(rule.command)
      if (!command || !evaluateContextExpr(command.enablement, context)) {
        continue
      }

      const rawPref = preferenceService.get(rule.preferenceKey) as PreferenceShortcutType | undefined
      const resolved = resolveCommandKeybinding({
        command: rule.command,
        preference: rawPref,
        context,
        platform: process.platform as SupportedPlatform
      })
      if (!resolved?.enabled || !resolved.binding.length) continue

      const handler = this.handlers.get(rule.command)
      if (!handler) continue

      if (resolved.accelerator) {
        desired.set(resolved.accelerator, { key: rule.preferenceKey, handler, window })
      }

      if (resolved.additionalBindings) {
        for (const variant of resolved.additionalBindings) {
          const variantAccelerator = variant.join('+')
          if (variantAccelerator) {
            desired.set(variantAccelerator, { key: rule.preferenceKey, handler, window })
          }
        }
      }
    }

    const activeKeys = new Set(Array.from(desired.values(), (entry) => entry.key))
    for (const key of this.conflictedKeys) {
      if (!activeKeys.has(key)) {
        this.clearRegistrationConflict(key)
      }
    }

    // Unregister shortcuts that are no longer needed or have a different handler
    for (const [accelerator, previous] of this.registeredAccelerators) {
      const entry = desired.get(accelerator)
      if (!entry || entry.handler !== previous.handler || entry.window !== previous.window) {
        try {
          globalShortcut.unregister(accelerator)
        } catch (error) {
          logger.debug(`Failed to unregister shortcut accelerator: ${accelerator}`, error as Error)
        }
        this.registeredAccelerators.delete(accelerator)
      }
    }

    // Register new or changed shortcuts
    for (const [accelerator, { key, handler, window: win }] of desired) {
      if (!this.registeredAccelerators.has(accelerator)) {
        try {
          const success = globalShortcut.register(accelerator, () => {
            const targetWindow = win?.isDestroyed?.() ? undefined : win
            try {
              handler(targetWindow)
            } catch (error) {
              logger.error(`Shortcut handler threw for accelerator: ${accelerator}`, error as Error)
            }
          })
          if (success) {
            this.registeredAccelerators.set(accelerator, { key, handler, window: win })
            this.clearRegistrationConflict(key)
          } else {
            logger.warn(`Failed to register shortcut ${accelerator}: accelerator is held by another application`)
            this.markRegistrationConflict(key, accelerator)
          }
        } catch (error) {
          logger.error(`Failed to register shortcut ${accelerator}`, error as Error)
          this.markRegistrationConflict(key, accelerator)
        }
      }
    }
  }

  private reregisterShortcuts(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return
    this.registerGlobalShortcuts(this.mainWindow)
  }

  private unregisterAll(): void {
    for (const accelerator of this.registeredAccelerators.keys()) {
      try {
        globalShortcut.unregister(accelerator)
      } catch (error) {
        logger.debug(`Failed to unregister shortcut accelerator: ${accelerator}`, error as Error)
      }
    }
    this.registeredAccelerators.clear()
  }

  private resetRuntimeState(): void {
    this.mainWindow = null
    this.registeredWindows.clear()
    this.conflictedKeys.clear()
  }

  private markRegistrationConflict(key: CommandShortcutPreferenceKey<CommandId>, accelerator: string): void {
    if (this.conflictedKeys.has(key)) {
      return
    }

    this.conflictedKeys.add(key)
    this.emitRegistrationConflict({ key, accelerator, hasConflict: true })
  }

  private clearRegistrationConflict(key: CommandShortcutPreferenceKey<CommandId>): void {
    if (!this.conflictedKeys.delete(key)) {
      return
    }
    this.emitRegistrationConflict({ key, hasConflict: false })
  }

  private emitRegistrationConflict(payload: {
    key: ShortcutPreferenceKey
    accelerator?: string
    hasConflict: boolean
  }): void {
    application.get('WindowManager').broadcastToType(WindowType.Main, IpcChannel.Shortcut_RegistrationConflict, payload)
  }
}
