import { describe, expect, it } from 'vitest'

import { readTaskRunResult } from '../taskRunResult'

describe('readTaskRunResult', () => {
  it('reads a valid result', () => {
    expect(readTaskRunResult([' {"summary":" Checked 3 PRs. ","report":" PR #12 needs review. "} '])).toEqual({
      summary: 'Checked 3 PRs.',
      report: 'PR #12 needs review.'
    })
  })

  // Catches an empty or null report being delivered as a report.
  it('treats a null or blank report as nothing to report', () => {
    expect(readTaskRunResult(['{"summary":"Nothing new.","report":null}'])).toEqual({
      summary: 'Nothing new.',
      report: null
    })
    expect(readTaskRunResult(['{"summary":"Nothing new.","report":"  "}']).report).toBeNull()
  })

  it('reads a result that a runtime without structured replies wrapped in a code fence', () => {
    expect(readTaskRunResult(['```json\n{"summary":"Done.","report":null}\n```'])).toEqual({
      summary: 'Done.',
      report: null
    })
  })

  // Catches a malformed result dropping the report or storing a summary it never had.
  it('keeps the trimmed reply as the report when the result is not valid', () => {
    for (const reply of [
      'Your PR #12 needs review.',
      '{"summary":"Done."}',
      '{"summary":"Done.","report":null,"extra":1}',
      'Here it is: {"summary":"Done.","report":null}'
    ]) {
      expect(readTaskRunResult([`  ${reply}  `])).toEqual({ summary: null, report: reply })
    }
  })

  // Catches commentary before the result making a valid result unreadable.
  it('reads the result from the last text part and falls back to the whole reply', () => {
    expect(readTaskRunResult(['Checking the PRs now.', '{"summary":"Checked 3 PRs.","report":null}'])).toEqual({
      summary: 'Checked 3 PRs.',
      report: null
    })
    expect(readTaskRunResult(['First, ', 'PR #12 needs review. '])).toEqual({
      summary: null,
      report: 'First, PR #12 needs review.'
    })
  })

  it('treats an empty reply as a run without a report', () => {
    expect(readTaskRunResult(['   '])).toEqual({ summary: null, report: null })
  })
})
