import type { VirtualizerProps } from 'virtua'

// jsdom has no viewport to measure. Render every row through the real message list's keyed renderer.
export function Virtualizer<T>({ data, children }: VirtualizerProps<T>) {
  return typeof children === 'function' ? Array.from(data ?? [], children) : children
}
