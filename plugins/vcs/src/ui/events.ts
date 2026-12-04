export interface SelectedDiff {
  readonly workspacePath: string
  readonly path: string
}

let selected: SelectedDiff | null = null
const listeners = new Set<(next: SelectedDiff | null) => void>()

/**
 * Hands the file picked in the session details section to the diff right panel.
 * The panel can mount after the pick, so the last value is readable synchronously.
 */
export function setSelectedDiff(next: SelectedDiff | null): void {
  selected = next
  for (const listener of listeners) listener(next)
}

export function getSelectedDiff(): SelectedDiff | null {
  return selected
}

export function subscribeSelectedDiff(listener: (next: SelectedDiff | null) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
