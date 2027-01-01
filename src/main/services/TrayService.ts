import { win32 } from 'node:path'

import type { MenuItemConstructorOptions } from 'electron'
import { Menu, nativeImage, nativeTheme, Tray } from 'electron'
import { v5 as uuidv5 } from 'uuid'

import { application } from '@application'
import { loggerService } from '@logger'
import { type Activatable, BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { isLinux, isMac, isPortable, isWin } from '@main/core/platform'
import { getNormalizedExecutablePath } from '@main/core/preboot/userDataLocation'
import { t } from '@main/i18n'
import { getApplicationId } from '@main/utils/appEdition'
import { isRunningWindowsExecutableSigned } from '@main/utils/windowsExecutableSignature'

import icon from '../../../build/tray_icon.png?asset'
import iconDark from '../../../build/tray_icon_dark.png?asset'
import iconLight from '../../../build/tray_icon_light.png?asset'

const logger = loggerService.withContext('TrayService')

/** Stable notification-area identity for Explorer (see #21294, #21484). */
function getWindowsTrayGuid(): string {
  const executablePath = win32.resolve(getNormalizedExecutablePath()).toLowerCase()
  return uuidv5(`${getApplicationId()}:${executablePath}`, uuidv5.URL)
}

function shouldUseWindowsTrayGuid(): boolean {
  if (!isPortable) return true
  // Unsigned portable nightlies extract to a new path each launch; Explorer rejects a
  // stable GUID that does not match the running unsigned executable path.
  return isRunningWindowsExecutableSigned()
}

@Injectable('TrayService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['ComputerUseService', 'InterpretationSessionService'])
export class TrayService extends BaseService implements Activatable {
  private tray: Tray | null = null
  private contextMenu: Menu | null = null

  protected async onInit() {
    this.watchConfigChanges()
    this.registerDisposable(
      application.get('ComputerUseService').onControlsChanged(() => {
        void this.syncVisibility().catch((error) => logger.error('Failed to update control tray', error))
      })
    )
    this.registerDisposable(
      application.get('InterpretationSessionService').onStateChanged(() => {
        if (this.isActivated) this.updateContextMenu()
      })
    )
  }

  protected async onReady() {
    if (application.get('PreferenceService').get('app.tray.enabled')) {
      await this.activate()
    }
  }

  onActivate(): void {
    const iconPath = isMac ? (nativeTheme.shouldUseDarkColors ? iconLight : iconDark) : icon
    let trayIcon: string | Electron.NativeImage = iconPath

    if (isMac) {
      const resizedImage = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
      resizedImage.setTemplateImage(true)
      trayIcon = resizedImage
    } else if (isLinux) {
      trayIcon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
    }

    const tray = isWin && shouldUseWindowsTrayGuid() ? new Tray(trayIcon, getWindowsTrayGuid()) : new Tray(trayIcon)

    this.tray = tray

    this.updateContextMenu()

    if (isLinux) {
      this.tray.setContextMenu(this.contextMenu)
    }

    this.tray.setToolTip('Cherry Studio')

    this.tray.on('right-click', () => {
      if (this.contextMenu) {
        this.tray?.popUpContextMenu(this.contextMenu)
      }
    })

    this.tray.on('click', () => {
      const preferenceService = application.get('PreferenceService')
      const quickAssistantEnabled = preferenceService.get('feature.quick_assistant.enabled')
      const clickTrayToShowQuickAssistant = preferenceService.get('feature.quick_assistant.click_tray_to_show')

      if (quickAssistantEnabled && clickTrayToShowQuickAssistant) {
        application.get('QuickAssistantService').showQuickAssistant()
      } else {
        application.get('MainWindowService').showMainWindow()
      }
    })
  }

  onDeactivate(): void {
    if (this.tray) {
      this.tray.destroy()
      this.tray = null
    }
    this.contextMenu = null
  }

  private updateContextMenu() {
    const preferenceService = application.get('PreferenceService')
    const quickAssistantEnabled = preferenceService.get('feature.quick_assistant.enabled')
    const selectionAssistantEnabled = preferenceService.get('feature.selection.enabled')

    const template = [
      {
        label: t('tray.show_window'),
        click: () => application.get('MainWindowService').showMainWindow()
      },
      quickAssistantEnabled && {
        label: t('tray.show_quick_assistant'),
        click: () => application.get('QuickAssistantService').showQuickAssistant()
      },
      (isWin || isMac) && {
        label: t('selection.name') + (selectionAssistantEnabled ? ' - On' : ' - Off'),
        click: () => {
          application.get('SelectionService').toggleEnabled()
          this.updateContextMenu()
        }
      },
      ...this.interpretationMenu(),
      ...this.computerUseMenu(),
      { type: 'separator' },
      {
        label: t('tray.quit'),
        click: () => this.quit()
      }
    ].filter(Boolean) as MenuItemConstructorOptions[]

    this.contextMenu = Menu.buildFromTemplate(template)
    if (isLinux) this.tray?.setContextMenu(this.contextMenu)
  }

  private interpretationMenu(): MenuItemConstructorOptions[] {
    if (!application.get('PreferenceService').get('feature.interpretation.enabled')) return []
    const service = application.get('InterpretationSessionService')
    const { state } = service.getSnapshot()
    if (state.phase === 'idle' || state.phase === 'stopped' || state.phase === 'failed') {
      return [{ label: t('tray.interpretation.start'), click: () => void service.startSaved() }]
    }
    // By session and action, so a menu that was open while the session changed never does the opposite.
    const { phase, sessionId } = state
    const act = (action: () => unknown) => () => {
      void (async () => action())().catch((error) => logger.warn('The tray could not control a session', error))
    }
    return [
      phase === 'paused'
        ? { label: t('tray.interpretation.resume'), click: act(() => service.resume(sessionId)) }
        : {
            label: t('tray.interpretation.pause'),
            enabled: phase === 'running' || phase === 'reconnecting',
            click: act(() => service.pause(sessionId))
          },
      {
        label: t('tray.interpretation.stop'),
        enabled: phase !== 'stopping',
        click: act(() => service.stop(sessionId))
      }
    ]
  }

  private computerUseMenu(): MenuItemConstructorOptions[] {
    const service = application.get('ComputerUseService')
    const controls = service.getControls()
    if (!controls.length) return []
    const statusLabels = {
      opening: t('tray.computer_use.opening'),
      active: t('tray.computer_use.active'),
      stopping: t('tray.computer_use.stopping'),
      stopped: t('tray.computer_use.stopped'),
      unconfirmed: t('tray.computer_use.unconfirmed')
    }
    return [
      {
        label: t('tray.computer_use.title'),
        submenu: [
          ...controls.map((control): MenuItemConstructorOptions => {
            const canAllow = control.status === 'stopped' || (control.status === 'unconfirmed' && !control.appId)
            return {
              label: t('tray.computer_use.entry', {
                app: (control.appName ?? t('tray.computer_use.all_apps')).replaceAll('&', '&&'),
                task: control.label.replaceAll('&', '&&'),
                status: statusLabels[control.status]
              }),
              submenu: [
                {
                  label: canAllow ? t('tray.computer_use.allow') : t('tray.computer_use.stop'),
                  enabled: canAllow || control.status === 'opening' || control.status === 'active',
                  click: () => {
                    if (canAllow) service.allowControl(control.ownerId, control.appId)
                    else if (control.appId) void service.stopApp(control.ownerId, control.appId)
                  }
                }
              ]
            }
          }),
          { type: 'separator' },
          {
            label: t('tray.computer_use.stop_all'),
            enabled: controls.some((control) => ['opening', 'active'].includes(control.status)),
            click: () => {
              void service.stopAll()
            }
          }
        ]
      }
    ]
  }

  private async syncVisibility(): Promise<void> {
    const needed =
      application.get('PreferenceService').get('app.tray.enabled') ||
      application.get('ComputerUseService').getControls().length > 0
    if (needed) {
      await this.activate()
      this.updateContextMenu()
    } else await this.deactivate()
  }

  private watchConfigChanges() {
    const preferenceService = application.get('PreferenceService')
    this.registerDisposable(
      preferenceService.subscribeChange('app.tray.enabled', () => {
        void this.syncVisibility().catch((error) => logger.error('Failed to update tray visibility', error))
      })
    )
    this.registerDisposable(
      preferenceService.subscribeChange('app.language', () => {
        if (this.isActivated) this.updateContextMenu()
      })
    )
    this.registerDisposable(
      preferenceService.subscribeChange('feature.quick_assistant.enabled', () => {
        if (this.isActivated) this.updateContextMenu()
      })
    )
    this.registerDisposable(
      preferenceService.subscribeChange('feature.selection.enabled', () => {
        if (this.isActivated) this.updateContextMenu()
      })
    )
    this.registerDisposable(
      preferenceService.subscribeChange('feature.interpretation.enabled', () => {
        if (this.isActivated) this.updateContextMenu()
      })
    )
  }

  private quit() {
    application.quit()
  }
}
