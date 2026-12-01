import { realpathSync } from 'node:fs'
import path from 'node:path'

export type PathNameBehavior = { caseSensitive: boolean; unicodeSensitive: boolean }

/** Preserve claims beneath missing directories or a parent that was replaced by a file. */
export function nearestExistingRealPathSync(value: string): string {
  let current = path.resolve(value)
  const missing: string[] = []
  for (;;) {
    try {
      return path.join(realpathSync.native(current), ...missing)
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      const parent = path.dirname(current)
      if (parent === current) throw error
      missing.unshift(path.basename(current))
      current = parent
    }
  }
}

function splitPathSegments(value: string): string[] {
  const segments = value.split(path.sep)
  if (segments.length > 1 && segments[segments.length - 1] === '') segments.pop()
  return segments
}

function createSegmentMatcher(
  paths: readonly string[],
  behaviors: ReadonlyMap<string, PathNameBehavior>,
  mode: 'overlap' | 'containment'
): (candidate: string) => boolean {
  const targets = paths.flatMap((value) => [path.resolve(value), nearestExistingRealPathSync(value)])
  const matches = (target: string, candidate: string) => {
    const a = splitPathSegments(target)
    const b = splitPathSegments(candidate)
    if (mode === 'containment' && b.length < a.length) return false
    const limit = mode === 'containment' ? a.length : Math.min(a.length, b.length)
    for (let i = 0; i < limit; i++) {
      const parent = a.slice(0, i).join(path.sep) || path.parse(target).root
      const behavior = behaviors.get(parent)
      const key = (segment: string) => {
        if (behavior?.unicodeSensitive === false) segment = segment.normalize('NFC')
        return behavior?.caseSensitive === false ? segment.toLowerCase() : segment
      }
      if (key(a[i]) !== key(b[i])) return false
    }
    return true
  }
  return (candidate) => {
    const candidates = [path.resolve(candidate), nearestExistingRealPathSync(candidate)]
    return targets.some((target) => candidates.some((value) => matches(target, value)))
  }
}

export function createPathOverlapCheck(
  paths: readonly string[],
  behaviors: ReadonlyMap<string, PathNameBehavior>
): (candidate: string) => boolean {
  return createSegmentMatcher(paths, behaviors, 'overlap')
}

export function createPathContainmentCheck(
  paths: readonly string[],
  behaviors: ReadonlyMap<string, PathNameBehavior>
): (candidate: string) => boolean {
  return createSegmentMatcher(paths, behaviors, 'containment')
}
