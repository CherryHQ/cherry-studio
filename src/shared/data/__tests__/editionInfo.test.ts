import { describe, expect, it } from 'vitest'

import {
  EDITION_COMPARISON_ROW_IDS,
  EDITION_DOWNLOAD_URLS,
  getEditionComparisonCellKey,
  getEditionDownloadUrl,
  getEditionLabelKey
} from '../editionInfo'

describe('editionInfo', () => {
  it('keeps official edition download URLs on the canonical hosts', () => {
    expect(EDITION_DOWNLOAD_URLS.cn).toBe('https://cherryai.com.cn/download')
    expect(EDITION_DOWNLOAD_URLS.global).toBe('https://cherryai.com/download')
  })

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

  it('resolves download URLs', () => {
    expect(getEditionDownloadUrl('cn')).toBe(EDITION_DOWNLOAD_URLS.cn)
    expect(getEditionDownloadUrl('global')).toBe(EDITION_DOWNLOAD_URLS.global)
  })
})
