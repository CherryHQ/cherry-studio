import type { PrArtifact } from './server/rpcContract'

/** Prefer the displayed commit, breaking ties in favor of the first list. */
export function selectPrArtifacts(
  head: string | undefined,
  primary: PrArtifact[],
  fallback: PrArtifact[]
): PrArtifact[] {
  const current = new Map<number, PrArtifact>()
  const other = new Map<number, PrArtifact>()
  for (const list of [primary, fallback]) {
    for (const item of list) {
      if (current.has(item.number)) continue
      if (item.commitOid === head) {
        current.set(item.number, item)
        other.delete(item.number)
      } else if (!other.has(item.number)) {
        other.set(item.number, item)
      }
    }
  }
  return [...current.values(), ...other.values()]
}
