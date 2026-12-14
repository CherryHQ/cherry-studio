import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { AppEdition } from '@shared/types/appEdition'

const logger = loggerService.withContext('AppEditionService')

class AppEditionService {
  private edition: AppEdition | undefined
  private ready: Promise<void> | undefined
  private readonly listeners = new Set<() => void>()

  initialize(): Promise<void> {
    return (this.ready ??= this.watch())
  }

  readonly getEdition = (): AppEdition =>
    this.edition ?? (typeof __APP_EDITION__ !== 'undefined' ? __APP_EDITION__ : 'global')

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private setEdition(edition: AppEdition): void {
    if (this.edition === edition) return
    this.edition = edition
    for (const listener of this.listeners) listener()
  }

  private async watch(): Promise<void> {
    try {
      ipcApi.on('app.edition_changed', (edition) => this.setEdition(edition))
      const snapshot = await ipcApi.request('app.edition.get')
      // An event received during bootstrap is newer than the initial snapshot.
      if (this.edition === undefined) this.setEdition(snapshot)
    } catch (error) {
      logger.warn('Failed to load the desktop edition', { error })
    }
  }
}

export const appEditionService = new AppEditionService()
