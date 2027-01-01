/**
 * Keeps voices apart in a stream, following nemotron-diarization.cc of sherpa-onnx.
 * Copyright (c) 2026 Xiaomi Corporation, Pingfeng Luo. Licensed under Apache-2.0, see NOTICE.txt.
 *
 * The network sees a short window of new sound and, before it, a context: the moments in which each voice was
 * heard best, then the latest sound. The context is what makes a voice keep its number. Nothing else is remembered.
 */
import { LogMel, MEL_BINS } from './logMel'
import { ACTIVITY_SAMPLES, MAX_VOICES } from './protocol'

export const EMBEDDING_SIZE = 512
/** One embedding covers eight rows of 10 ms. */
const ROWS = 8
/** Embeddings of new sound per step, and those after them that only help to understand it. */
const CHUNK = 9
const LOOKAHEAD = 4
export const WINDOW_EMBEDDINGS = CHUNK + LOOKAHEAD
export const WINDOW_ROWS = WINDOW_EMBEDDINGS * ROWS
/** Embeddings of the latest sound. Measured: half as many save no time and confuse voices more often in a noisy room. */
const RECENT = 80
/** Embeddings that stand for the voices heard so far. */
const REMEMBERED = 264
/** Each voice keeps this many at least, one of them for silence. */
const SHARE = REMEMBERED / MAX_VOICES - 1
const STRONG = Math.floor(SHARE * 0.75)
const WEAK = Math.floor(SHARE * 1.5)
const ENOUGH = Math.floor(SHARE * 0.5)
const BOOST = Math.LN2
const NEWNESS = 0.05

export interface NetworkInput {
  /** `WINDOW_ROWS` rows of the mel spectrum. */
  readonly features: Float32Array
  readonly context: Float32Array
}
export interface NetworkOutput {
  /** For every 10 ms of context and window, one value per voice. Above zero means that it speaks. */
  readonly logits: Float32Array
  /** Of the window. */
  readonly embeddings: Float32Array
  /** What silence looks like. */
  readonly silence: Float32Array
}
export type Network = (input: NetworkInput) => Promise<NetworkOutput>

export class VoiceTracker {
  private mel = new LogMel()
  private features = new Float32Array(0)
  private context = new Float32Array(0)
  /** How much of the context stands for voices. The latest sound follows. */
  private remembered = 0
  /** How clearly each voice was heard in the remembered part, from the step that chose it. */
  private clarity: Float32Array[] = []
  private samples = 0
  private answeredRows = 0
  /** Rows of silence that were added to get an answer. */
  private added: { from: number; to: number }[] = []

  constructor(private readonly network: Network) {}

  /** Returns one byte for every 10 ms that the network has answered. */
  async push(audio: Float32Array): Promise<Uint8Array> {
    this.samples += audio.length
    const rows = this.mel.push(audio)
    const features = new Float32Array(this.features.length + rows.length)
    features.set(this.features)
    features.set(rows, this.features.length)
    this.features = features
    const activity: number[] = []
    while (this.features.length >= WINDOW_ROWS * MEL_BINS) activity.push(...(await this.step()))
    return Uint8Array.from(activity)
  }

  /** Answers everything up to here, as if silence followed. The voices stay known. */
  async flush(): Promise<Uint8Array> {
    const started = (ACTIVITY_SAMPLES - (this.samples % ACTIVITY_SAMPLES)) % ACTIVITY_SAMPLES
    const from = (this.samples + started) / ACTIVITY_SAMPLES
    if (from <= this.answeredRows) return new Uint8Array(0)
    const to = from + WINDOW_ROWS
    this.added.push({ from, to })
    return this.push(new Float32Array(to * ACTIVITY_SAMPLES - this.samples))
  }

  private async step(): Promise<number[]> {
    const output = await this.network({
      features: this.features.slice(0, WINDOW_ROWS * MEL_BINS),
      context: this.context
    })
    const start = (this.context.length / EMBEDDING_SIZE) * ROWS
    const activity: number[] = []
    for (let row = 0; row < CHUNK * ROWS; row++) {
      let voices = 0
      for (let voice = 0; voice < MAX_VOICES; voice++) {
        if (output.logits[(start + row) * MAX_VOICES + voice] > 0) voices |= 1 << voice
      }
      const at = this.answeredRows + row
      if (!this.added.some(({ from, to }) => at >= from && at < to)) activity.push(voices)
    }
    this.answeredRows += CHUNK * ROWS
    this.added = this.added.filter(({ to }) => to > this.answeredRows)
    this.features = this.features.slice(CHUNK * ROWS * MEL_BINS)
    this.remember(output)
    return activity
  }

  private remember({ logits, embeddings, silence }: NetworkOutput): void {
    const context = new Float32Array(this.context.length + CHUNK * EMBEDDING_SIZE)
    context.set(this.context)
    context.set(embeddings.subarray(0, CHUNK * EMBEDDING_SIZE), this.context.length)
    this.context = context
    if (context.length / EMBEDDING_SIZE - this.remembered <= RECENT) return
    const candidates = this.remembered + RECENT
    if (candidates <= REMEMBERED) {
      this.remembered = candidates
      return
    }
    const clarity = [...this.clarity]
    for (let index = clarity.length; index < candidates; index++) clarity.push(clarityOf(logits, index))
    const chosen = chooseMoments(clarity)
    const rest = context.subarray(candidates * EMBEDDING_SIZE)
    this.context = new Float32Array(REMEMBERED * EMBEDDING_SIZE + rest.length)
    chosen.forEach((index, slot) =>
      this.context.set(
        index === undefined
          ? silence.subarray(0, EMBEDDING_SIZE)
          : context.subarray(index * EMBEDDING_SIZE, (index + 1) * EMBEDDING_SIZE),
        slot * EMBEDDING_SIZE
      )
    )
    this.context.set(rest, REMEMBERED * EMBEDDING_SIZE)
    this.clarity = chosen.map((index) => (index === undefined ? new Float32Array(MAX_VOICES) : clarity[index]))
    this.remembered = REMEMBERED
  }
}

/** The mean probability of each voice over the rows of one embedding. */
function clarityOf(logits: Float32Array, index: number): Float32Array {
  const mean = new Float32Array(MAX_VOICES)
  for (let row = index * ROWS; row < (index + 1) * ROWS; row++) {
    for (let voice = 0; voice < MAX_VOICES; voice++) {
      mean[voice] += 1 / (1 + Math.exp(-logits[row * MAX_VOICES + voice])) / ROWS
    }
  }
  return mean
}

/**
 * Chooses the moments to remember, in their order. Every voice gets its share, and moments in which it speaks alone
 * come first. `undefined` stands for silence, which separates the voices and fills what is left.
 */
export function chooseMoments(clarity: readonly Float32Array[]): (number | undefined)[] {
  const ranked: { order: number; index?: number; score: number }[] = []
  for (let voice = 0; voice < MAX_VOICES; voice++) {
    const scored = clarity.map((row, index) => {
      const alone = row.reduce((sum, p, other) => (other === voice ? sum : sum + Math.log(Math.max(0.25, 1 - p))), 0)
      const score = row[voice] > 0.5 ? Math.log(row[voice]) + alone + BOOST : -Infinity
      return { order: voice * (clarity.length + 1) + index, index, score }
    })
    const clear = scored.filter(({ score }) => score > 0).length
    for (const moment of scored) {
      if (clear >= ENOUGH && moment.score <= 0) moment.score = -Infinity
      else if (moment.index >= REMEMBERED) moment.score += NEWNESS
    }
    scored
      .toSorted(byScore)
      .slice(0, WEAK)
      .forEach((moment, rank) => (moment.score += rank < STRONG ? 3 * BOOST : BOOST))
    ranked.push(...scored, { order: voice * (clarity.length + 1) + clarity.length, score: Infinity })
  }
  return ranked
    .toSorted(byScore)
    .slice(0, REMEMBERED)
    .map((moment) => (moment.score === -Infinity ? { ...moment, order: Infinity, index: undefined } : moment))
    .toSorted((a, b) => (a.order === b.order ? 0 : a.order - b.order))
    .map(({ index }) => index)
}

/** Infinite scores are equal, and subtracting them would give no number. */
const byScore = (a: { score: number; order: number }, b: { score: number; order: number }) =>
  a.score === b.score ? a.order - b.order : b.score > a.score ? 1 : -1
