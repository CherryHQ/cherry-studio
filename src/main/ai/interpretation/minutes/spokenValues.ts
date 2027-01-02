/** Languages whose number words, weekdays and relative dates are understood here. Digits are read in every language. */
const READABLE = new Set(['zh', 'ja', 'en'])

export const canReadValues = (language: string) => READABLE.has(language.split('-')[0].toLowerCase())

/** One number in a text, with everything it can stand for: `1.500` is 1.5 or 1500, and 15:00 may have been "three". */
interface NumberReading {
  readonly text: string
  readonly values: readonly number[]
  /** A word such as "three" or 三, which is often no statement about a number. */
  readonly word?: boolean
  /** "March" says nothing about three things. In 3/14 either number can be the month. */
  readonly month?: boolean | 'maybe'
}

const exact = (value: number) => Number(value.toPrecision(12))

const HAN_DIGITS: Record<string, number> = Object.fromEntries(
  [...'零一二三四五六七八九'].map((digit, value) => [digit, value] as const)
)
const HAN_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1e3, 万: 1e4, 亿: 1e8 }
const SAME_CHARACTER: Record<string, string> = { 〇: '零', 两: '二', 兩: '二', 萬: '万', 億: '亿', 點: '点', 號: '号' }

const ENGLISH_ONES =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'
const ENGLISH_ORDINALS =
  'zeroth first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth'
const ENGLISH_TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'
const ENGLISH_SMALL = new Map<string, number>([
  ...ENGLISH_ONES.split(' ').map((word, value) => [word, value] as const),
  ...ENGLISH_ORDINALS.split(' ').map((word, value) => [word, value] as const),
  ...ENGLISH_TENS.split(' ').flatMap(
    (word, index) =>
      [
        [word, (index + 2) * 10],
        [word.replace(/y$/, 'ieth'), (index + 2) * 10]
      ] as const
  )
])
const ENGLISH_SCALES: Record<string, number> = { hundred: 100, thousand: 1e3, million: 1e6, billion: 1e9 }
const ENGLISH_WORD = [...ENGLISH_SMALL.keys(), ...Object.keys(ENGLISH_SCALES)].sort((a, b) => b.length - a.length)
const ENGLISH_NUMBER = new RegExp(
  `\\b(?:${ENGLISH_WORD.join('|')})(?:(?:\\s+and)?[\\s-]+(?:${ENGLISH_WORD.join('|')}))*\\b`,
  'gi'
)
const ENGLISH_MONTHS = 'January February March April May June July August September October November December'.split(
  ' '
)
/** "May" alone is more often a verb. */
const MONTH = new RegExp(
  `\\b(${ENGLISH_MONTHS.filter((name) => name !== 'May').join('|')}|May(?= \\d)|(?<=\\b(?:in|by|of|from|to|until|since|early|mid|late|\\d+(?:st|nd|rd|th)?) )May)\\b`,
  'g'
)

const TIME = /(?<!\d)([01]?\d|2[0-4]):([0-5]\d)(?!\d)/g
const DIGITS_WITH_SCALE = /(\d+(?:\.\d+)?)[\s-]*(hundred|thousand|million|billion|bn|k|m)\b/gi
const DIGITS = /\d+(?:[.,]\d+)*/g
/** Digits may be mixed in, as in 3万5千. */
const HAN_NUMBER = /(?:\d+(?:\.\d+)?|[零一二三四五六七八九十百千万亿])+/g
const HAN_MONTH = /(?:[一二三四五六七八九十]{1,3}|(?<!\d)\d{1,2})\s*月/g
/** Here the small ones count as well: 五号. */
const HAN_DAY = /([一二三四五六七八九十]{1,3})(?=[号日](?!曜))/g
/** Either number of 3/14, and the last two of 2027-03-14. */
const DIGITS_IN_DATE = /(?<=\d[-/])\d{1,2}(?!\d)|(?<!\d)\d{1,2}(?=[-/]\d)/g
/** 周五 is no number five. But 每周三次 is three times a week, and no Wednesday. */
const HAN_WEEKDAY =
  /(?:周|週|星期|礼拜|禮拜)([一二三四五六日天])(?!(?:十[一二三四五六七八九]?)?(?:[次个個遍趟顿頓]|天(?![气氣])|小[时時]|[场場](?![地馆館])|[节節](?![目日])))/g
/** They hold a number character and say nothing about a number. */
const PHRASES = /百分之|十分(?!钟|鐘|之)|十足|万一|统一|唯一|一[些样起定直下点般切共旦]/g

const normalize = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/[〇两兩萬億點號]/g, (character) => SAME_CHARACTER[character])
    .replace(HAN_WEEKDAY, ' | ')
    .replace(/(?<=\d)\s+(?=[百千万亿])/g, '')

/** Takes what matches out of the text, so that no later pattern reads it again. */
function take(text: string, pattern: RegExp, read: (match: RegExpExecArray) => void): string {
  return text.replace(pattern, (...groups) => {
    read(groups as unknown as RegExpExecArray)
    return ' | '
  })
}

/** `1,500` and `1.500` may be thousands or a fraction, depending on the country. */
function digitValues(text: string): number[] {
  const thousands = /^\d{1,3}(?:[.,]\d{3})+$/.test(text) ? [Number(text.replace(/[.,]/g, ''))] : []
  const parts = text.split(/[.,]/)
  if (parts.length < 3) return [Number(parts.join('.')), ...thousands]
  if (!/^\d{1,3}(?:(?:,\d{3})+\.|(?:\.\d{3})+,)\d+$/.test(text)) return thousands
  return [Number(`${parts.slice(0, -1).join('')}.${parts.at(-1)}`)]
}

/** 二零二七 is 2027, 三千五 is 3500, and 三四百 is 300 or 400. */
function hanValues(text: string): number[] {
  const tokens = text.match(/\d+(?:\.\d+)?|\D/g) ?? []
  const digit = (token: string | undefined) =>
    token === undefined ? undefined : (HAN_DIGITS[token] ?? (/^\d/.test(token) ? Number(token) : undefined))
  if (tokens.every((token) => digit(token) !== undefined)) return [Number(tokens.map(digit).join(''))]

  const ranges: number[] = []
  let total = 0
  let section = 0
  let open: number | undefined
  let lastUnit = 1
  tokens.forEach((token, index) => {
    const value = digit(token)
    if (value !== undefined) {
      if (open) ranges.push(open * (HAN_UNITS[tokens[index + 1]] ?? 1))
      open = value
      if (value === 0) lastUnit = 1
      return
    }
    const unit = HAN_UNITS[token]
    if (unit >= 1e4) {
      total = (total + section + (open ?? 0)) * unit
      section = 0
    } else {
      section += (open ?? 1) * unit
    }
    open = undefined
    lastUnit = unit
  })
  if (open) section += lastUnit >= 100 ? (open * lastUnit) / 10 : open
  return [exact(total + section), ...ranges]
}

/** "twenty twenty-seven" is 20 and 27, and also the year 2027. */
function englishValues(text: string): number[] {
  const numbers: number[] = []
  let total = 0
  let current = 0
  let started = false
  const finish = () => {
    if (started) numbers.push(total + current)
    total = 0
    current = 0
    started = false
  }
  for (const word of text.toLowerCase().split(/[\s-]+/)) {
    const small = ENGLISH_SMALL.get(word)
    const scale = ENGLISH_SCALES[word]
    if (small !== undefined) {
      const fits = current % 100 === 0 || (current % 10 === 0 && current % 100 >= 20 && small < 10)
      if (started && !fits) finish()
      current += small
      started = true
    } else if (scale === 100) {
      current = (current || 1) * 100
      started = true
    } else if (scale) {
      total += (current || 1) * scale
      current = 0
      started = true
    }
  }
  finish()
  const isPair = (value: number | undefined) => value !== undefined && value >= 10 && value < 100
  const years = numbers.flatMap((value, index) =>
    isPair(value) && isPair(numbers[index + 1]) ? [value * 100 + numbers[index + 1]] : []
  )
  return [...years, ...numbers]
}

function readNumbers(text: string): NumberReading[] {
  const readings: NumberReading[] = []
  const add = (found: string, values: readonly number[], kind?: Pick<NumberReading, 'word' | 'month'>) =>
    readings.push({ text: found.trim(), values, ...kind })
  let rest = normalize(text).replace(PHRASES, ' ')
  rest = take(rest, MONTH, ([found, name]) => add(found, [ENGLISH_MONTHS.indexOf(name) + 1], { month: true }))
  rest = take(rest, TIME, ([found, hour, minute]) => {
    add(found, [Number(hour), (Number(hour) + 12) % 24])
    if (Number(minute)) add(found, [Number(minute)])
  })
  rest = take(rest, DIGITS_WITH_SCALE, ([found, digits, unit]) => {
    const scale = { k: 1e3, m: 1e6, bn: 1e9 }[unit.toLowerCase()]
    const scaled = exact(Number(digits) * (scale ?? ENGLISH_SCALES[unit.toLowerCase()]))
    // "5 m" is more often a length.
    add(found, scale ? [scaled, Number(digits)] : [scaled])
  })
  rest = take(rest, DIGITS_IN_DATE, ([found]) => add(found, [Number(found)], { month: 'maybe' }))
  rest = take(rest, HAN_MONTH, ([found]) => add(found, hanValues(found.replace(/\s*月/, '')), { month: true }))
  rest = take(rest, HAN_DAY, ([found, number]) => add(found, hanValues(number)))
  rest = rest.replace(HAN_NUMBER, (number) => {
    if (/^\d+(?:\.\d+)?$/.test(number)) return number
    // 百货 and 千万 alone are no numbers.
    if (!/^[百千万亿]/.test(number)) add(number, hanValues(number), { word: true })
    return ' | '
  })
  rest = take(rest, ENGLISH_NUMBER, ([words]) => add(words, englishValues(words), { word: true }))
  take(rest, DIGITS, ([digits]) => {
    const values = digitValues(digits)
    if (values.length) add(digits, values)
    // A date or a version, such as 2027.1.8, is several numbers.
    else digits.split(/[.,]/).forEach((part) => add(digits, [Number(part)], { month: 'maybe' }))
  })
  return readings
}

/** What only listening reveals: 三点半 is also 3:30, and 一点五亿 is 150 million. */
function impliedNumbers(text: string): number[] {
  const spoken = normalize(text)
  const numbers: number[] = []
  const decimal = /([零一二三四五六七八九十百千]+|\d+)点([零一二三四五六七八九]+|\d+)([百千万亿]*)/g
  for (const [, whole, fraction, unit] of spoken.matchAll(decimal)) {
    // 点零五 is .05: the leading zero is lost when the digits are read as a number.
    const digits = String(hanValues(fraction)[0]).padStart(fraction.length, '0')
    const value = Number(`${hanValues(whole)[0]}.${digits}`)
    numbers.push(exact([...unit].reduce((product, character) => product * HAN_UNITS[character], value)))
  }
  const oneToNine = ENGLISH_ONES.split(' ').slice(0, 10)
  const englishDecimal = new RegExp(
    `\\b(${ENGLISH_WORD.join('|')})\\s+point((?:\\s+(?:${oneToNine.join('|')}))+)(?:\\s+(${Object.keys(ENGLISH_SCALES).join('|')}))?\\b`,
    'gi'
  )
  for (const [, whole, fraction, unit] of spoken.matchAll(englishDecimal)) {
    const digits = fraction
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .map((word) => oneToNine.indexOf(word))
    const value = Number(`${englishValues(whole)[0]}.${digits.join('')}`)
    numbers.push(exact(value * (unit ? ENGLISH_SCALES[unit.toLowerCase()] : 1)))
  }
  if (/半|\bhalf\b/i.test(spoken)) numbers.push(0.5, 30)
  if (/刻|\bquarter\b/i.test(spoken)) numbers.push(0.25, 15, 45)
  if (/\bdozen\b/i.test(spoken)) numbers.push(12)
  return numbers
}

const ENGLISH_WEEKDAYS = 'sunday monday tuesday wednesday thursday friday saturday'.split(' ')
const JAPANESE_WEEKDAY = /([日月火水木金土])曜日?/g
/** Longer expressions come first: "the day after tomorrow" is not tomorrow. */
const RELATIVE_DATES: readonly (readonly [string, RegExp])[] = [
  ['day+2', /(?<!大)[后後]天|明後日|あさって|\bday after tomorrow\b/gi],
  ['day-2', /(?<!大)前天|一昨日|おととい|\bday before yesterday\b/gi],
  ['day+1', /明[天日早晚]|明儿|あした|\btomorrow\b/gi],
  ['day-1', /昨[天日晚夜]|きのう|\byesterday\b|\blast night\b/gi],
  ['week+2', /下下[个個]?(?:周|週|星期|礼拜|禮拜)|再来週|\bweek after next\b/gi],
  ['week+1', /下[个個一]?(?:周|週|星期|礼拜|禮拜)|来週|\bnext (?:week|(?:sun|mon|tues|wednes|thurs|fri|satur)day)\b/gi],
  ['week-1', /上[个個一]?(?:周|週|星期|礼拜|禮拜)|先週|\blast (?:week|(?:sun|mon|tues|wednes|thurs|fri|satur)day)\b/gi],
  ['month+1', /下[个個]?月|来月|\bnext month\b/gi],
  ['month-1', /上[个個]?月|先月|\blast month\b/gi],
  ['year+1', /明年|来年|\bnext year\b/gi],
  ['year-1', /去年|昨年|\blast year\b/gi]
]

/**
 * Weekdays and relative dates, each with the words that were used. Words for today are left out: minutes use them for
 * the meeting itself.
 */
function readDates(text: string, language?: string): Map<string, string> {
  const dates = new Map<string, string>()
  const add = (day: number, words: string) => dates.set(`weekday-${day}`, words)
  // 星期天 and 星期日 are both Sunday.
  for (const [words, day] of text.matchAll(HAN_WEEKDAY)) add(HAN_DIGITS[day] ?? 0, words)
  for (const [words, day] of text.matchAll(JAPANESE_WEEKDAY)) add('日月火水木金土'.indexOf(day), words)
  ENGLISH_WEEKDAYS.forEach((name, index) => {
    const words = new RegExp(`\\b${name}s?\\b`, 'i').exec(text)
    if (words) add(index, words[0])
  })
  if (language && !canReadValues(language)) {
    const format = new Intl.DateTimeFormat(language, { weekday: 'long', timeZone: 'UTC' })
    const words = new Set(text.toLowerCase().match(/[\p{L}\p{M}]+/gu))
    for (let day = 0; day < 7; day++) {
      // 7 January 2024 was a Sunday.
      const name = format.format(Date.UTC(2024, 0, 7 + day))
      if (words.has(name.toLowerCase())) add(day, name)
    }
  }
  let rest = text
  for (const [date, pattern] of RELATIVE_DATES) {
    rest = rest.replace(pattern, (words) => {
      dates.set(date, words)
      return ' '
    })
  }
  return dates
}

/**
 * The numbers, weekdays and relative dates of a statement in `language` that were said in none of the texts.
 * Values are compared, not words, so "3", "三" and "three" are equal. Number words below ten are let through: they
 * belong to phrases like "one of them".
 */
export function unsaidValues(statement: string, language: string, said: readonly string[]): string[] {
  const spoken = said.flatMap(readNumbers)
  const months = new Set(spoken.filter(({ month }) => month).flatMap(({ values }) => values))
  const numbers = new Set([
    ...spoken.filter(({ month }) => month !== true).flatMap(({ values }) => values),
    ...said.flatMap(impliedNumbers)
  ])
  // Other languages have words for months that are not known here, such as 3월.
  const isSaid = (value: number, month: NumberReading['month']) =>
    numbers.has(value) || ((month || !canReadValues(language)) && months.has(value))
  const dates = new Set(said.flatMap((text) => [...readDates(text).keys()]))
  const unsaid = [
    ...readNumbers(statement)
      .filter(({ values, word }) => !(word && values.every((value) => value < 10)))
      .filter(({ values, month }) => !values.some((value) => isSaid(value, month)))
      .map(({ text }) => text),
    ...[...readDates(statement, language)].filter(([date]) => !dates.has(date)).map(([, words]) => words)
  ]
  return [...new Set(unsaid)]
}

/**
 * Whether a date in `language` still says what the quoted words say: "Monday" is not "next Monday", and "the end of
 * the month" is not "Friday". Languages that are not understood here are let through.
 */
export function keepsDate(date: string, language: string, quote: string): boolean {
  if (!canReadValues(language)) return true
  const valuesOf = (text: string) => [
    ...readDates(text).keys(),
    // 一周内 is "within a week".
    ...readNumbers(text).flatMap(({ values, word }) => (word && values[0] === 1 ? [] : values))
  ]
  const kept = new Set(valuesOf(date))
  const said = valuesOf(quote)
  const shifts = said.filter((value) => /^(?:week|month|year)[+-]/.test(String(value)))
  const weekdays = shifts.some((value) => String(value).startsWith('week'))
    ? said.filter((value) => String(value).startsWith('weekday-'))
    : []
  return (
    !said.length ||
    (said.some((value) => kept.has(value)) && [...shifts, ...weekdays].every((value) => kept.has(value)))
  )
}
