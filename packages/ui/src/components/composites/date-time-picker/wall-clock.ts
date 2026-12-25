export type DateTimeGranularity = 'day' | 'hour' | 'minute' | 'second'

export type WallClockParts = {
  year: number
  month: number
  day: number
  hours: number
  minutes: number
  seconds: number
}

export function dateToWallClock(date: Date): WallClockParts {
  return {
    year: date.getFullYear(),
    month: date.getMonth(),
    day: date.getDate(),
    hours: date.getHours(),
    minutes: date.getMinutes(),
    seconds: date.getSeconds()
  }
}

export function resolveWallClockDate(parts: WallClockParts, granularity: DateTimeGranularity): Date | null {
  const { year, month, day } = parts
  const hours = granularity === 'day' ? 0 : parts.hours
  const minutes = granularity === 'minute' || granularity === 'second' ? parts.minutes : 0
  const seconds = granularity === 'second' ? parts.seconds : 0
  const candidate = new Date(year, month, day, hours, minutes, seconds, 0)

  // Date silently advances nonexistent local times across a daylight saving gap.
  if (
    candidate.getFullYear() !== year ||
    candidate.getMonth() !== month ||
    candidate.getDate() !== day ||
    candidate.getHours() !== hours ||
    candidate.getMinutes() !== minutes ||
    candidate.getSeconds() !== seconds
  )
    return null

  return candidate
}
