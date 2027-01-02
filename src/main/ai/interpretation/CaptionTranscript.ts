import type { CaptionSegment, CaptionText, InterpretationGap } from '@shared/ai/interpretation'

const keepsSettled = (current: CaptionText, next: CaptionText) => next.settled.startsWith(current.settled)

function supersedes(current: CaptionSegment, next: CaptionSegment): boolean {
  if (next.revision <= current.revision) return false
  if (next.final) return true
  return (
    !current.final && keepsSettled(current.source, next.source) && keepsSettled(current.translation, next.translation)
  )
}

/** The latest accepted revision of every segment in one session, in order of first appearance. */
export class CaptionTranscript {
  private readonly bySegmentId = new Map<string, CaptionSegment>()
  readonly gaps: InterpretationGap[] = []

  /** Returns false for a revision that is old, reopens a final segment, or rewrites settled text. */
  apply(segment: CaptionSegment): boolean {
    const current = this.bySegmentId.get(segment.id)
    if (current && !supersedes(current, segment)) return false
    this.bySegmentId.set(segment.id, segment)
    return true
  }

  get segments(): CaptionSegment[] {
    return [...this.bySegmentId.values()]
  }
}
