import type { CaptionSegment, CaptionText } from '@shared/ai/interpretation'

/** A complete group stays at least this long before newer words push it out. */
const DWELL_MS = 1_000
/** The next group waits this long for a translation that does not come. */
const HOLD_MS = 3_000
export const LEAVE_MS = 220

const SIDES = ['source', 'translation'] as const
export type CaptionSide = (typeof SIDES)[number]
type PerSide = Readonly<Record<CaptionSide, number>>

export interface StageLayout {
  /** In pixels; 0 hides that side. */
  readonly lineHeight: PerSide
  readonly gap: number
  readonly height: number
  /** Lines of one side of one group. */
  readonly maxLines: number
  readonly countLines: (side: CaptionSide, text: CaptionText) => number
}

/** One utterance on the screen: speaker, original and translation appear, move and leave together. */
export interface StageGroup {
  /** The revision on the screen, which may be older than the latest one. */
  readonly segment: CaptionSegment
  /** Lines that have room. They never shrink while the layout stays the same. */
  readonly lines: PerSide
  /** Lines the text needs. When they exceed `lines`, the last ones are visible. */
  readonly textLines: PerSide
  /** When its final text appeared. From then on the text on the screen stays as it is. */
  readonly completeAt?: number
}

export interface PlacedGroup extends StageGroup {
  readonly y: number
}

export interface CaptionStage {
  /** Oldest first; the last one is at the bottom. All of them fit. */
  readonly groups: readonly PlacedGroup[]
  /** Groups that fade out while they move up. */
  readonly leaving: readonly (PlacedGroup & { readonly leftAt: number })[]
  readonly seen: ReadonlySet<string>
  readonly waiting?: { readonly id: string; readonly since: number }
  /** When to call `advanceStage` again even if nothing new arrives. */
  readonly wakeAt?: number
}

const textOf = ({ settled, tentative }: CaptionText) => settled + tentative
const hasText = (segment: CaptionSegment, { lineHeight }: StageLayout) =>
  SIDES.some((side) => lineHeight[side] > 0 && textOf(segment[side]).trim() !== '')
const heightOf = ({ lines }: StageGroup, { lineHeight }: StageLayout) =>
  SIDES.reduce((height, side) => height + lines[side] * lineHeight[side], 0)

function write(segment: CaptionSegment, layout: StageLayout, now: number, previous?: StageGroup): StageGroup {
  const count = (side: CaptionSide) =>
    layout.lineHeight[side] ? Math.max(1, layout.countLines(side, segment[side])) : 0
  const textLines = { source: count('source'), translation: count('translation') }
  const room = (side: CaptionSide) => Math.min(layout.maxLines, Math.max(textLines[side], previous?.lines[side] ?? 0))
  return {
    segment,
    textLines,
    lines: { source: room('source'), translation: room('translation') },
    ...(segment.final && { completeAt: now })
  }
}

/** Stacks groups upwards from the bottom. Groups above the top edge get a negative position. */
function place(groups: readonly StageGroup[], layout: StageLayout): PlacedGroup[] {
  let y = layout.height + layout.gap
  return groups
    .toReversed()
    .map((group) => {
      y -= layout.gap + heightOf(group, layout)
      return { ...group, y }
    })
    .reverse()
}

/** The current group always stays. An older one that does not fit leaves whole, with everything above it. */
function split(groups: readonly StageGroup[], layout: StageLayout) {
  const placed = place(groups, layout)
  const last = placed.findLastIndex(({ y }, index) => index < placed.length - 1 && y < -0.5)
  return { pushedOut: placed.slice(0, last + 1), fitting: placed.slice(last + 1) }
}

/** An unfinished group has nothing complete to read, so it does not hold anyone up. */
const dwelledAt = (groups: readonly StageGroup[]) =>
  Math.max(-Infinity, ...groups.map(({ completeAt }) => (completeAt === undefined ? -Infinity : completeAt + DWELL_MS)))

/** Shows the end of a transcript at once, for a window that opens in the middle of a session. */
export function openStage(segments: readonly CaptionSegment[], layout: StageLayout, now: number): CaptionStage {
  const visible = segments.filter((segment) => hasText(segment, layout))
  const groups = visible.slice(-layout.maxLines).map((segment) => write(segment, layout, now))
  return { groups: split(groups, layout).fitting, leaving: [], seen: new Set(visible.map(({ id }) => id)) }
}

/** Fits the same groups into a new layout. Only here may lines shrink. */
export function relayStage(stage: CaptionStage, layout: StageLayout): CaptionStage {
  const groups = stage.groups.map(({ segment, completeAt }) => ({ ...write(segment, layout, 0), completeAt }))
  return { ...stage, groups: split(groups, layout).fitting, leaving: [] }
}

/** Takes over new revisions and admits the next groups as far as the waiting rules allow it now. */
export function advanceStage(
  stage: CaptionStage,
  segments: readonly CaptionSegment[],
  layout: StageLayout,
  now: number
): CaptionStage {
  const seen = new Set(stage.seen)
  const leaving = stage.leaving.filter(({ leftAt }) => now - leftAt < LEAVE_MS)
  let groups: readonly StageGroup[] = stage.groups
  let wakeAt = Infinity
  let held = false

  const accept = (next: readonly StageGroup[]) => {
    const { pushedOut, fitting } = split(next, layout)
    leaving.push(...pushedOut.map((group) => ({ ...group, leftAt: now })))
    groups = fitting
  }

  for (const group of stage.groups) {
    const segment = segments.find(({ id }) => id === group.segment.id)
    if (!segment || segment.revision === group.segment.revision || group.completeAt !== undefined) continue
    const index = groups.findIndex((candidate) => candidate.segment.id === segment.id)
    // The current group's new line pushed it out a moment ago.
    if (index === -1) continue
    const written = write(segment, layout, now, group)
    const next = groups.with(index, written)
    const { pushedOut } = split(next, layout)
    if (!pushedOut.length) groups = next
    else if (index < groups.length - 1) {
      // People already read on below: keep the height and show the end of the text in it.
      groups = groups.with(index, { ...written, lines: group.lines })
    } else if (dwelledAt(pushedOut) <= now) accept(next)
    else {
      held = true
      wakeAt = dwelledAt(pushedOut)
    }
  }

  let waiting = stage.waiting
  for (;;) {
    const segment = segments.find((candidate) => !seen.has(candidate.id) && hasText(candidate, layout))
    if (!segment) {
      waiting = undefined
      break
    }
    if (waiting?.id !== segment.id) waiting = { id: segment.id, since: now }
    const next = [...groups, write(segment, layout, now)]
    const previous = groups.at(-1)
    if (previous) {
      if (held) break
      const readyAt =
        previous.completeAt === undefined ? waiting.since + HOLD_MS : dwelledAt(split(next, layout).pushedOut)
      if (readyAt > now) {
        wakeAt = Math.min(wakeAt, readyAt)
        break
      }
    }
    seen.add(segment.id)
    accept(next)
  }

  for (const { leftAt } of leaving) wakeAt = Math.min(wakeAt, leftAt + LEAVE_MS)
  return {
    groups: place(groups, layout),
    leaving,
    seen,
    ...(waiting && { waiting }),
    ...(wakeAt < Infinity && { wakeAt })
  }
}
