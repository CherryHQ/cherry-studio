export interface ExtensionPolicy {
  readonly cardinality?: 'one' | 'many'
  readonly maxPerPlugin?: number
}

export interface ExtensionPoint<T> {
  readonly id: string
  readonly policy: ExtensionPolicy
  readonly __contribution?: T
}

export interface PluginExtension<T = unknown> {
  point: ExtensionPoint<T>
  contribution: T
}
