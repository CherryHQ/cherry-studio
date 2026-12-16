import { randomUUID } from 'node:crypto'
import { setImmediate as nextImmediate } from 'node:timers/promises'

import { app, type BrowserWindow, dialog } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import { t } from '@main/i18n'
import type { AppQuitConfirmationRequestPayload } from '@shared/ipc/schemas/app'
import type { WindowId } from '@shared/ipc/types'

const logger = loggerService.withContext('RuntimeQuitConfirmationService')
export const QUIT_CONFIRMATION_PRESENTATION_TIMEOUT_MS = 3_000

type PromptResult = boolean | 'fallback'

function presentable(win: BrowserWindow): boolean {
  return !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused()
}

function revealMain(win?: BrowserWindow): boolean {
  if (win && presentable(win)) return true
  try {
    application.get('MainWindowService').showMainWindow()
    return true
  } catch (error) {
    logger.warn('Cannot reveal Main for quit confirmation', error as Error)
    return false
  }
}

@Injectable('RuntimeQuitConfirmationService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['RuntimeActivityService', 'WindowManager', 'MainWindowService'])
export class RuntimeQuitConfirmationService extends BaseService {
  private pendingPrompt: {
    requestId: string
    windowId: WindowId
    acknowledge: () => boolean
    deliver: () => void
    settle: (result: PromptResult) => void
  } | null = null

  protected onInit(): void {
    this.registerDisposable(
      application.registerQuitGuard(() => {
        if (!application.get('RuntimeActivityService').hasActiveTasks()) return true
        return this.confirmInterruptAndQuit()
      })
    )
  }

  protected onStop(): void {
    this.pendingPrompt?.settle(false)
  }

  acknowledgePrompt(requestId: string, senderId: WindowId | null): boolean {
    const prompt = this.pendingPrompt
    return !!prompt && prompt.windowId === senderId && prompt.requestId === requestId && prompt.acknowledge()
  }

  respondPrompt(requestId: string, decision: 'continue' | 'quit', senderId: WindowId | null): void {
    const prompt = this.pendingPrompt
    if (prompt && prompt.windowId === senderId && prompt.requestId === requestId) prompt.settle(decision === 'quit')
  }

  onMainRendererReady(senderId: WindowId): void {
    if (this.pendingPrompt?.windowId === senderId) this.pendingPrompt.deliver()
  }

  private async confirmInterruptAndQuit(): Promise<boolean> {
    const payload = {
      requestId: randomUUID(),
      title: t('dialog.quit_active_tasks.title'),
      message: t('dialog.quit_active_tasks.message'),
      detail: t('dialog.quit_active_tasks.detail'),
      continueLabel: t('dialog.quit_active_tasks.continue'),
      quitLabel: t('dialog.quit_active_tasks.quit')
    }
    const result = await this.askInApp(payload)
    if (result !== 'fallback') return result

    // Leave the original native before-quit stack even if window creation failed synchronously.
    await nextImmediate()
    if (application.isQuitting || this.isStopped || this.isDestroyed) return false
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: payload.title,
      message: payload.message,
      detail: payload.detail,
      buttons: [payload.continueLabel, payload.quitLabel],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    return response === 1
  }

  private async askInApp(payload: AppQuitConfirmationRequestPayload): Promise<PromptResult> {
    const manager = application.get('WindowManager')
    if (!revealMain(manager.getWindowsByType(WindowType.Main)[0])) return 'fallback'
    const win = manager.getWindowsByType(WindowType.Main)[0]
    if (!win || win.isDestroyed()) return 'fallback'
    const windowId = manager.getWindowId(win)
    const contents = win.webContents
    if (!windowId || contents.isDestroyed() || contents.isCrashed()) return 'fallback'

    const ipc = application.get('IpcApiService')
    const { requestId } = payload
    return new Promise<PromptResult>((resolve) => {
      let acked = false
      let settled = false
      const settle = (result: PromptResult) => {
        if (settled) return
        settled = true
        if (this.pendingPrompt?.requestId === requestId) this.pendingPrompt = null
        clearTimeout(timer)
        app.off('before-quit', onBeforeQuit)
        win.off('show', deliver)
        win.off('restore', deliver)
        win.off('focus', deliver)
        win.off('closed', unavailable)
        win.off('unresponsive', unavailable)
        contents.off('render-process-gone', unavailable)
        contents.off('did-navigate', onNavigate)
        contents.off('did-fail-load', onFailLoad)
        resolve(result)
        try {
          if (!contents.isDestroyed()) ipc.send(windowId, 'app.quit_confirmation.ended', { requestId })
        } catch (error) {
          logger.warn('Cannot dismiss quit confirmation', error as Error)
        }
      }
      const unavailable = () => settle('fallback')
      const onNavigate = () => {
        if (acked) unavailable()
      }
      const onFailLoad = (
        _event: Electron.Event,
        code: number,
        _description: string,
        _url: string,
        isMainFrame: boolean
      ) => {
        if (acked && isMainFrame && code !== -3) unavailable()
      }
      const deliver = () => {
        if (settled || acked || !presentable(win)) return
        try {
          ipc.send(windowId, 'app.quit_confirmation.requested', payload)
        } catch (error) {
          logger.warn('Cannot present quit confirmation', error as Error)
          unavailable()
        }
      }
      const acknowledge = () => {
        if (settled) return false
        if (acked) return true
        if (!presentable(win)) return false
        clearTimeout(timer)
        acked = true
        return true
      }
      const armDeadline = () => setTimeout(unavailable, QUIT_CONFIRMATION_PRESENTATION_TIMEOUT_MS).unref()
      let timer = armDeadline()
      const onBeforeQuit = () => {
        if (settled) return
        if (application.isQuitting) return settle(false)
        if (!revealMain(win)) return unavailable()
        if (settled) return
        if (win.isDestroyed() || contents.isDestroyed() || contents.isCrashed()) return unavailable()
        // A previously mounted host may have disappeared without a renderer crash.
        if (acked) {
          acked = false
          timer = armDeadline()
          deliver()
        }
      }

      this.pendingPrompt = { requestId, windowId, acknowledge, deliver, settle }
      // oxlint-disable-next-line lifecycle/no-direct-quit -- Application coalesces repeats, so only observe them to restore the prompt.
      app.on('before-quit', onBeforeQuit)
      win.on('show', deliver)
      win.on('restore', deliver)
      win.on('focus', deliver)
      win.once('closed', unavailable)
      win.once('unresponsive', unavailable)
      contents.once('render-process-gone', unavailable)
      contents.on('did-navigate', onNavigate)
      contents.on('did-fail-load', onFailLoad)
      deliver()
    })
  }
}
