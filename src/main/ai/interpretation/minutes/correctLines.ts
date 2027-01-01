import type { CheckedPoint } from './checkPoints'
import { dataLine } from './minutesRequest'
import { readObjects } from './readAnswer'

/** A line of an answer that failed the checks. */
export interface FailedLine {
  /** As the model wrote it. */
  readonly answer: unknown
  /** Written for the model. */
  readonly problem: string
  /** Those that exist. */
  readonly sources: readonly number[]
}

interface CorrectionContext {
  readonly checkAgain: (object: object) => CheckedPoint | FailedLine
  /** Undefined when the model gave no answer. */
  readonly ask: (correction: string) => Promise<string | undefined>
  readonly sourceField: 'sources' | 'from'
}

const isFailed = (line: CheckedPoint | FailedLine): line is FailedLine => 'problem' in line

const correctionOf = (
  failed: readonly FailedLine[],
  sourceField: string
) => `You have already answered, and these lines of your answer failed a check:
<failed>
${failed.map(({ answer, problem }, index) => dataLine({ fix: index + 1, problem, answer })).join('\n')}
</failed>

Answer with the corrected lines only. Each has the same "section" as before and the number of its line: {"fix":1,"section":"…","text":"…","${sourceField}":[…]}. Often "${sourceField}" is incomplete. If something was not said at all, take it out of the text. Leave out a line that cannot be corrected. "end" is again the last line.`

/**
 * Gives the model one chance to correct what failed the checks, with the reason. A corrected line takes the place of
 * the failed one, and what fails again is dropped.
 */
export async function correctLines(
  lines: readonly (CheckedPoint | FailedLine)[],
  { checkAgain, ask, sourceField }: CorrectionContext
): Promise<{ points: CheckedPoint[]; dropped: (readonly number[])[] }> {
  const failed = lines.filter(isFailed)
  const answer = failed.length ? await ask(correctionOf(failed, sourceField)) : undefined
  const corrections = answer === undefined ? [] : readObjects(answer).objects

  const points: CheckedPoint[] = []
  const dropped: (readonly number[])[] = []
  for (const line of lines) {
    if (!isFailed(line)) {
      points.push(line)
      continue
    }
    const correction = corrections.find(({ fix }) => Number(fix) === failed.indexOf(line) + 1)
    const corrected = correction && checkAgain(correction)
    if (corrected && !isFailed(corrected)) points.push(corrected)
    else dropped.push(line.sources.length ? line.sources : (corrected?.sources ?? []))
  }
  return { points, dropped }
}
