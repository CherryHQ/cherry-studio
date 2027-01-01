import { MAX_VOICES } from '@main/ai/localModel'

const ROW_MS = 10

/** Which voices spoke in a session, by session time. It knows voices by their position only. */
export class VoiceRecord {
  /** One byte for every 10 ms. Bit n is set while voice n speaks. */
  private rows = new Uint8Array(6_000)

  /** Adds what was heard from `atMs` on and returns where it ends. */
  add(atMs: number, activity: Uint8Array): number {
    const from = Math.round(atMs / ROW_MS)
    const to = from + activity.length
    if (to > this.rows.length) {
      const grown = new Uint8Array(Math.max(to, this.rows.length * 2))
      grown.set(this.rows)
      this.rows = grown
    }
    this.rows.set(activity, from)
    return to * ROW_MS
  }

  /**
   * The voice that is heard most between two times, if it speaks for `minMs` and for its `share` of the time that all
   * voices have together.
   */
  clearVoice(fromMs: number, toMs: number, { minMs, share }: { minMs: number; share: number }): number | undefined {
    const spoken = new Array<number>(MAX_VOICES).fill(0)
    for (const voices of this.rows.subarray(Math.round(fromMs / ROW_MS), Math.round(toMs / ROW_MS))) {
      for (let voice = 0; voice < MAX_VOICES; voice++) if ((voices >> voice) & 1) spoken[voice] += ROW_MS
    }
    const longest = Math.max(...spoken)
    const together = spoken.reduce((sum, ms) => sum + ms, 0)
    return longest > 0 && longest >= minMs && longest >= share * together ? spoken.indexOf(longest) : undefined
  }
}
