import type { CaptionSegment, CaptionSpeaker, CaptionText, InterpretationGap } from '@shared/ai/interpretation'

import type { EngineSegment, EngineSpeaker } from './engineTypes'

const keepsSettled = (current: CaptionText, next: CaptionText) => next.settled.startsWith(current.settled)

function supersedes(current: EngineSegment, next: EngineSegment): boolean {
  if (next.revision <= current.revision) return false
  if (next.final) return true
  return (
    !current.final && keepsSettled(current.source, next.source) && keepsSettled(current.translation, next.translation)
  )
}

/** A speaker, or nobody, and every caption that changes with them. */
export interface SpeakerChange {
  readonly speaker?: CaptionSpeaker
  readonly segmentIds: readonly string[]
}

/** The latest accepted revision of every segment in one session, in order of first appearance, and who speaks. */
export class CaptionTranscript {
  private readonly bySegmentId = new Map<string, EngineSegment>()
  /** In the order they were first told apart. */
  private readonly speakers = new Map<string, EngineSpeaker>()
  /** Set from outside the engine, whose later revisions do not know about it. */
  private readonly labels = new Map<string, string>()
  private readonly names = new Map<string, string>()
  readonly gaps: InterpretationGap[] = []

  /** Returns what to publish, or nothing for a revision that is old, reopens a final segment, or rewrites settled text. */
  apply(segment: EngineSegment): CaptionSegment | undefined {
    const current = this.bySegmentId.get(segment.id)
    if (current && !supersedes(current, segment)) return undefined
    this.bySegmentId.set(segment.id, segment)
    if (segment.speaker) this.speakers.set(segment.speaker.id, segment.speaker)
    return this.publishedOf(segment)
  }

  /** No speaker takes the label back. Returns nothing when there is no such segment, or when nothing changes. */
  label(segmentId: string, speakerId: string | undefined): SpeakerChange | undefined {
    const segment = this.bySegmentId.get(segmentId)
    if (!segment) return undefined
    const before = this.speakerIdOf(segment)
    if (speakerId === undefined) {
      this.labels.delete(segmentId)
    } else {
      this.labels.set(segmentId, speakerId)
      if (!this.speakers.has(speakerId)) this.speakers.set(speakerId, { id: speakerId, match: 'none' })
    }
    if (this.speakerIdOf(segment) === before) return undefined
    return { speaker: this.publishedOf(segment).speaker, segmentIds: [segmentId] }
  }

  /** An empty name brings back what was known before. Returns nothing for a speaker who is not in this transcript. */
  rename(speakerId: string, name: string): SpeakerChange | undefined {
    if (!this.speakers.has(speakerId)) return undefined
    if (name) this.names.set(speakerId, name)
    else this.names.delete(speakerId)
    const segmentIds = [...this.bySegmentId.values()]
      .filter((segment) => this.speakerIdOf(segment) === speakerId)
      .map(({ id }) => id)
    return { speaker: this.describe(speakerId), segmentIds }
  }

  get segments(): CaptionSegment[] {
    return [...this.bySegmentId.values()].map((segment) => this.publishedOf(segment))
  }

  private speakerIdOf({ id, speaker }: EngineSegment): string | undefined {
    return this.labels.get(id) ?? speaker?.id
  }

  private publishedOf(segment: EngineSegment): CaptionSegment {
    const { speaker: _, ...text } = segment
    const speakerId = this.speakerIdOf(segment)
    return speakerId === undefined ? text : { ...text, speaker: this.describe(speakerId) }
  }

  private describe(speakerId: string): CaptionSpeaker {
    const number = [...this.speakers.keys()].indexOf(speakerId) + 1
    const name = this.names.get(speakerId)
    return { ...this.speakers.get(speakerId)!, number, ...(name && { name, match: 'manual' }) }
  }
}
