import { describe, expect, it } from 'vitest'

import {
  EDITION_CLOUD_ORIGINS,
  EDITION_COMPARISON_ROW_IDS,
  EDITION_DOWNLOAD_URLS,
  EDITION_PRIVACY_URLS,
  EDITION_WEBSITE_URLS,
  getEditionComparisonCellKey,
  getEditionDownloadUrl,
  getEditionLabelKey,
  getEditionSwitchImpact
} from '../editionInfo'

describe('editionInfo', () => {
  it('keeps official edition URLs on the canonical hosts', () => {
    expect(EDITION_DOWNLOAD_URLS.cn).toBe('https://cherryai.com.cn/download')
    expect(EDITION_DOWNLOAD_URLS.global).toBe('https://cherryai.com/download')
    expect(EDITION_WEBSITE_URLS.cn).toBe('https://cherryai.com.cn')
    expect(EDITION_WEBSITE_URLS.global).toBe('https://cherryai.com')
    expect(EDITION_CLOUD_ORIGINS.cn).toBe('https://cloud.cherryai.com.cn')
    expect(EDITION_CLOUD_ORIGINS.global).toBe('https://cloud.cherryai.com')
    expect(EDITION_PRIVACY_URLS.cn).toContain('cherryai.com.cn')
    expect(EDITION_PRIVACY_URLS.global).toContain('cherryai.com')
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

  it('resolves download URLs and switching impact', () => {
    expect(getEditionDownloadUrl('cn')).toBe(EDITION_DOWNLOAD_URLS.cn)
    expect(getEditionDownloadUrl('global')).toBe(EDITION_DOWNLOAD_URLS.global)
    expect(getEditionSwitchImpact('cn', 'cn')).toEqual({ kind: 'same' })
    expect(getEditionSwitchImpact('global', 'global')).toEqual({ kind: 'same' })
    expect(getEditionSwitchImpact('cn', 'global')).toEqual({ kind: 'cross', from: 'cn', to: 'global' })
    expect(getEditionSwitchImpact('global', 'cn')).toEqual({ kind: 'cross', from: 'global', to: 'cn' })
  })
})
