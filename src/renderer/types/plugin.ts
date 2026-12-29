import type { ExtensionPoint } from '@cherrystudio/plugin-sdk/ui'

export interface PluginExtension<T = unknown> {
  point: ExtensionPoint<T>
  contribution: T
}
