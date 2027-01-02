import { describe, expect, it } from 'vitest'

import enUs from '@renderer/i18n/locales/en-us.json'
import jaJp from '@renderer/i18n/locales/ja-jp.json'

const catalogs = import.meta.glob<Record<string, string>>('../../../../i18n/locales/*.json', {
  eager: true,
  import: 'default'
})

const scopeKeys = [
  'settings.tool.file_processing.reset_options',
  'settings.tool.file_processing.features.image_to_text.tooltip',
  'settings.tool.file_processing.features.document_to_markdown.tooltip'
] as const

describe('file-processing scope copy', () => {
  it('keeps the file-processing scope copy populated', () => {
    // The wording of these tooltips is owned by the settings copy on main; this guard
    // only checks each scope still explains itself instead of pinning exact prose.
    for (const key of scopeKeys) {
      expect(enUs[key]?.trim().length ?? 0).toBeGreaterThan(0)
    }
    expect(jaJp['settings.tool.file_processing.reset_options_confirm']?.trim().length ?? 0).toBeGreaterThan(0)
  })

  it('translates reset labels and scope tooltips in every renderer locale', () => {
    expect(Object.keys(catalogs)).toHaveLength(18)
    for (const [path, catalog] of Object.entries(catalogs)) {
      if (path.endsWith('/en-us.json')) continue
      for (const key of scopeKeys) {
        expect(catalog[key], `${path}: ${key}`).toBeTruthy()
        expect(catalog[key], `${path}: ${key}`).not.toBe(enUs[key])
      }
    }
  })
})
