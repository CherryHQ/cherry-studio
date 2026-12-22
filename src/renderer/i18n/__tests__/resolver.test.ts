import dayjs from 'dayjs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { appLanguageOptions, isAppLanguage } from '@renderer/i18n/languages'
import i18n, { initI18n, setDayjsLocale } from '@renderer/i18n/resolver'
import { DOCTOR_CHECK_CATALOG, DOCTOR_CHECK_IDS } from '@shared/types/doctor'
import { doctorCheckDetailKey, doctorCheckTitleKey } from '@shared/utils/doctor'

// The global renderer setup already calls initI18n(); these tests assert the
// lazy-load contract (on-demand pack loading, fallback, idempotency) explicitly.
// The mock preference language is zh-CN (tests/__mocks__/renderer/PreferenceService).
describe('renderer i18n lazy init', () => {
  let originalLanguage: string

  beforeAll(() => {
    // Capture after the global setup's initI18n() has run — at module-collection
    // time lazy init hasn't fired yet, so i18n.language would still be undefined.
    originalLanguage = i18n.language
  })

  afterAll(async () => {
    await i18n.changeLanguage(originalLanguage)
  })

  it('initializes with the preference language and loads its pack on demand', async () => {
    await initI18n()
    await i18n.changeLanguage('zh-CN')

    expect(i18n.language).toBe('zh-CN')
    expect(i18n.hasResourceBundle('zh-CN', 'translation')).toBe(true)
    expect(i18n.t('common.copy')).toBe('复制')
  })

  it('lazy-loads a not-yet-loaded pack when switching language', async () => {
    await i18n.changeLanguage('en-US')

    expect(i18n.language).toBe('en-US')
    expect(i18n.hasResourceBundle('en-US', 'translation')).toBe(true)
    expect(i18n.t('common.copy')).toBe('Copy')
  })

  it('lazy-loads the Italian pack when switching language', async () => {
    await i18n.changeLanguage('it-IT')

    expect(i18n.hasResourceBundle('it-IT', 'translation')).toBe(true)
    expect(i18n.t('common.copy')).toBe('Copia')
  })

  it('uses natural Japanese wording for the copy source code tooltip', async () => {
    await i18n.changeLanguage('ja-JP')

    expect(i18n.t('code_block.copy.source')).toBe('ソースコードをコピー')
  })

  it('offers Korean and loads Korean text when selected', async () => {
    expect(appLanguageOptions.find((option) => option.value === 'ko-KR')?.label).toBe('한국어')
    expect(isAppLanguage('ko-KR')).toBe(true)
    await i18n.changeLanguage('ko-KR')

    expect(i18n.t('common.copy')).toBe('복사')
  })

  it('formats dates in Korean after switching the date locale', () => {
    const originalLocale = dayjs.locale()
    try {
      setDayjsLocale('ko-KR')
      expect(dayjs('2026-11-18').format('MMMM dddd')).toBe('11월 수요일')
    } finally {
      dayjs.locale(originalLocale)
    }
  })

  it('lazy-loads the Turkish pack when switching language', async () => {
    await i18n.changeLanguage('tr-TR')

    expect(i18n.hasResourceBundle('tr-TR', 'translation')).toBe(true)
    expect(i18n.t('common.copy')).toBe('Kopyala')
  })

  it('uses the Turkish dialog term Ajan in the model runtime hint', async () => {
    await i18n.changeLanguage('tr-TR')

    const runtime = i18n.t('library.config.agent.field.runtime.option.pi_durable')
    const hint = i18n.t('library.config.agent.field.model.runtime_hint', { runtime })

    expect(i18n.t('library.config.dialogs.create.agent_title')).toMatch(/ajan/i)
    expect(hint.match(/Pi Durable/g)).toHaveLength(1)
    expect(hint).not.toContain('{{runtime}}')
    expect(hint).not.toMatch(/aracı/i)
    expect(hint).toMatch(/ajan/i)
  })

  it('lazy-loads the Thai pack when switching language', async () => {
    await i18n.changeLanguage('th-TH')

    expect(i18n.hasResourceBundle('th-TH', 'translation')).toBe(true)
    expect(i18n.t('common.copy')).toBe('คัดลอก')
  })

  it.each([
    ['el-GR', 'περιβάλλον εκτέλεσης'],
    ['th-TH', 'รันไทม์']
  ])('localizes the Agent model hint in %s and retains the Pi Durable name', async (language, term) => {
    await i18n.loadLanguages(language)
    const t = i18n.getFixedT(language)
    const hint = t('library.config.agent.field.model.runtime_hint', {
      runtime: t('library.config.agent.field.runtime.option.pi_durable')
    })

    expect(hint).toContain(term)
    expect(hint).not.toMatch(/\bruntime\b/i)
    expect(hint).toContain('Pi Durable')
  })

  it('defines English labels for every Doctor check and declared detail', async () => {
    await i18n.changeLanguage('en-US')

    for (const checkId of DOCTOR_CHECK_IDS) {
      const titleKey = doctorCheckTitleKey(checkId)
      expect(i18n.exists(titleKey), `Missing Doctor title: ${titleKey}`).toBe(true)

      for (const variant of DOCTOR_CHECK_CATALOG[checkId].details) {
        const detailKey = doctorCheckDetailKey(checkId, variant)
        expect(i18n.exists(detailKey), `Missing Doctor detail: ${detailKey}`).toBe(true)
      }
    }
  })

  it('falls back to en-US for a non-catalog language without throwing', async () => {
    await expect(i18n.changeLanguage('en-GB')).resolves.toBeTypeOf('function')

    // en-GB has no pack; resolution falls through the fallback chain to en-US.
    expect(i18n.t('common.copy')).toBe('Copy')
  })
})

// Catches a count falling back to English where i18next asks for a `_few` / `_many` form the locale lacks.
describe('renderer i18n plural forms', () => {
  afterAll(async () => {
    await i18n.changeLanguage('zh-CN')
  })

  it.each([
    [1, '1 competenza'],
    [2, '2 competenze'],
    [10, '10 competenze'],
    [1_000_000, '1000000 competenze']
  ])('formats the Italian plugin badge for count %i as %s', async (count, badge) => {
    await i18n.changeLanguage('it-IT')
    expect(i18n.t('settings.plugins.skillsCountBadge', { count })).toBe(badge)
  })

  it.each([
    [1, '1 file is not supported'],
    [2, '2 files are not supported']
  ])('formats the English rejection for count %i', async (count, message) => {
    await i18n.changeLanguage('en-US')
    expect(i18n.t('chat.input.file_not_supported_count', { count })).toBe(message)
  })

  it.each(['ru-RU', 'pl-PL', 'cs-CZ', 'ro-RO'])(
    'counts unsupported files and plugin skills in %s without falling back to English',
    async (language) => {
      await i18n.changeLanguage(language)
      for (const key of ['chat.input.file_not_supported_count', 'settings.plugins.skillsCountBadge']) {
        for (const count of [1, 2, 5, 25]) {
          const text = i18n.t(key, { count })
          expect(text).toContain(String(count))
          expect(text).not.toBe(i18n.t(key, { count, lng: 'en-US' }))
        }
      }
    }
  )

  it.each([
    ['ru-RU', 2],
    ['ru-RU', 5],
    ['ro-RO', 2],
    ['ro-RO', 25]
  ])('counts in %s at %i without the English fallback', async (language, count) => {
    await initI18n()
    await i18n.changeLanguage(language)

    for (const key of [
      'message.tools.identity_card.changes',
      'chat.profile_pane.outputs.count',
      'chat.profile_pane.recent_topics.messages'
    ]) {
      const text = i18n.t(key, { count })
      expect(text).toContain(String(count))
      expect(text).not.toBe(i18n.t(key, { count, lng: 'en-US' }))
    }
  })
})

// Issue #29094: the preview panel and its refresh-failure prompt must name the same action with one term.
describe('MCP resource preview terminology', () => {
  afterAll(async () => {
    await i18n.changeLanguage('zh-CN')
  })

  it.each(['th-TH', 'ru-RU'])(
    'names the preview in the %s refresh failure with the preview button term',
    async (language) => {
      await i18n.changeLanguage(language)

      const button = i18n.t('common.preview')
      const prompt = i18n.t('settings.mcp.resources.refreshFailed')

      expect(prompt.toLowerCase()).toContain(button.toLowerCase())
    }
  )
})
