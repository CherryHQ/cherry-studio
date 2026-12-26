import type { PrArtifact } from './server/rpcContract'

export const PR_ARTIFACT_CREDENTIAL_CHANGED = 'GH_ARTIFACT_CREDENTIAL_CHANGED'

/** Prefer the displayed commit, breaking ties in favor of the first list. */
export function selectPrArtifacts(head: string | undefined, ...lists: PrArtifact[][]): PrArtifact[] {
  const current = new Map<number, PrArtifact>()
  const other = new Map<number, PrArtifact>()
  for (const list of lists) {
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
