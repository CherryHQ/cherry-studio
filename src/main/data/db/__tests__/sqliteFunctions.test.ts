import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { registerSqliteFunctions } from '../sqliteFunctions'

describe('registerSqliteFunctions search_regexp', () => {
  let sqlite: Database.Database

  const matches = (pattern: string, text: string): number => {
    const row = sqlite.prepare('SELECT search_regexp(?, ?) AS matched').get(pattern, text) as { matched: number }
    return row.matched
  }

  beforeAll(() => {
    sqlite = new Database(':memory:')
    registerSqliteFunctions(sqlite)
  })

  afterAll(() => {
    sqlite.close()
  })

  it.each([
    ['MCV_RawCheckout', 'Render <MCV_RawCheckout /> here.'],
    ['MCV_UnclosedCheckout', '```jsx\n<MCV_UnclosedCheckout />']
  ])('matches raw text for %s even when markdown stripping removes it', (pattern, text) => {
    expect(matches(pattern, text)).toBe(1)
  })

  it('still matches markdown-stripped text when inline formatting splits the literal', () => {
    expect(matches('50%', 'Save 50`%` off today.')).toBe(1)
  })

  it.each([
    ['50%', 'Save 50X off today.'],
    ['MCV_RawCheckout', 'Render <OtherComponent /> here.']
  ])('returns 0 when neither raw nor stripped text matches %s', (pattern, text) => {
    expect(matches(pattern, text)).toBe(0)
  })
})
