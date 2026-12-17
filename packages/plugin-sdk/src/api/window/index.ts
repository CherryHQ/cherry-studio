import type { Activation } from '../activation'

export interface PluginNotificationInput {
  readonly level: 'info' | 'success' | 'warn' | 'error'
  readonly title: string
  readonly description?: string
}

export interface WindowApi {
  notify(input: PluginNotificationInput): void
  openExternalUrl(url: string): Promise<void>
}

export function createWindowApi(host: WindowApi, { assertActive, bind }: Activation): WindowApi {
  return {
    notify(input) {
      assertActive()
      host.notify(input)
    },
    openExternalUrl: bind((_signal, url) => host.openExternalUrl(url))
  }
}
