const ROW_MS = 10
/** A shorter "mm-hm" is no turn. Measured: with 400 ms more captions are cut without need, with 1 s more hold two people. */
const TURN_MS = 600
/** The speaker goes on, so what the other one said was an interjection. */
const BACK_MS = 300

/** Notices when someone else begins to speak. While two voices are heard at once, nobody has taken over yet. */
export class VoiceTurns {
  private speaker?: number
  private other?: { readonly voice: number; readonly fromMs: number; aloneMs: number; interruptedMs: number }

  /** Takes what was heard from `atMs` on and returns when turns began. They are found `TURN_MS` late or later. */
  add(atMs: number, activity: Uint8Array): number[] {
    const turns: number[] = []
    activity.forEach((voices, row) => {
      if (!voices) return
      if (this.speaker !== undefined && (voices >> this.speaker) & 1) {
        if (this.other && (this.other.interruptedMs += ROW_MS) >= BACK_MS) this.other = undefined
        return
      }
      if (!this.other || !((voices >> this.other.voice) & 1)) {
        const voice = Math.log2(voices & -voices)
        this.other = { voice, fromMs: atMs + row * ROW_MS, aloneMs: 0, interruptedMs: 0 }
      }
      this.other.aloneMs += ROW_MS
      if (this.other.aloneMs < TURN_MS) return
      if (this.speaker !== undefined) turns.push(this.other.fromMs)
      this.speaker = this.other.voice
      this.other = undefined
    })
    return turns
  }
}
