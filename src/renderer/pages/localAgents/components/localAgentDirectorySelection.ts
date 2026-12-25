/**
 * Selection rules for the local-agent directory (Agent Services settings).
 *
 * The entry order is persisted, but the selected entry used to reset to a
 * hard-coded default on every visit (#27014). The selection now persists too:
 * an explicit route request wins, then the last viewed entry, then the
 * default. A persisted id can outlive its entry (archived custom agent), in
 * which case the user's top entry is the fallback rather than a blank pane.
 */

export const DEFAULT_SELECTED_AGENT_ID = 'claude'

/** Entry shape the directory's sort produces; only the lookup fields matter here. */
export type DirectoryEntryRef = { id: string; agent?: { id: string } }

/** Pick the entry to select on page entry: explicit route id > last viewed > default. */
export function initialSelectedId(requestedId: string | undefined, persistedId: string): string {
  return requestedId ?? (persistedId || undefined) ?? DEFAULT_SELECTED_AGENT_ID
}

export function selectionExists(selected: string, listedEntries: readonly DirectoryEntryRef[]): boolean {
  return listedEntries.some((entry) => entry.id === selected || entry.agent?.id === selected)
}

/**
 * Entry to fall back to when the current selection matches nothing listed
 * (e.g. its custom agent was archived): the user's top entry, if any.
 */
export function fallbackSelectedId(listedEntries: readonly DirectoryEntryRef[]): string | undefined {
  return listedEntries[0]?.id
}
