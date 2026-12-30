import { describe, expect, it } from 'vitest'

import { EDITION_COMPARISON_ROW_IDS, getEditionComparisonCellKey, getEditionLabelKey } from '../editionInfo'

describe('editionInfo', () => {
  it('covers every comparison dimension from the issue scope', () => {
    expect([...EDITION_COMPARISON_ROW_IDS]).toEqual([
      'providers',
      'aiNotices',
      'miniApps',
      'cherryCloud',
      'downloadUpdate',
      'localData'
    ])
    for (const row of EDITION_COMPARISON_ROW_IDS) {
      expect(getEditionComparisonCellKey(row, 'cn')).toBe(`settings.about.edition.compare.${row}.cn`)
      expect(getEditionComparisonCellKey(row, 'global')).toBe(`settings.about.edition.compare.${row}.global`)
    }
  })

  it('labels editions with shared terminology keys', () => {
    expect(getEditionLabelKey('cn')).toBe('settings.about.edition.cn')
    expect(getEditionLabelKey('global')).toBe('settings.about.edition.global')
  })
})
