/** Covers locale plural forms that the English-parity catalog rules would otherwise reject or drop. */
import * as fs from 'fs'
import * as path from 'path'

import { createInstance } from 'i18next'
import { describe, expect, it } from 'vitest'

import { localeKeySpec, localeOnlyPluralSiblings, pluralStems } from '../i18n-plurals'

const base = {
  'chat.lane_other': 'Other',
  days_lt_one: 'Less than 1 day',
  days_one: '{{count}} day',
  days_other: '{{count}} days',
  title: 'Title'
}

describe('pluralStems', () => {
  it('only treats keys with both _one and _other as plural', () => {
    expect([...pluralStems(base)]).toEqual(['days'])
  })
})

describe('localeKeySpec', () => {
  it('requires every Polish plural form, translated from the English _other text', () => {
    const spec = localeKeySpec(base, 'pl-pl.json')
    expect([...spec.required].sort()).toEqual([
      'chat.lane_other',
      'days_few',
      'days_lt_one',
      'days_many',
      'days_one',
      'days_other',
      'title'
    ])
    expect(spec.sourceKey.get('days_many')).toBe('days_other')
  })

  it('requires every Russian plural form', () => {
    const spec = localeKeySpec(base, 'ru-ru.json')
    expect(spec.required.has('days_few')).toBe(true)
    expect(spec.required.has('days_many')).toBe(true)
  })

  it('requires every Czech and Romanian plural form', () => {
    expect(localeKeySpec(base, 'cs-cz.json').required.has('days_many')).toBe(true)
    expect(localeKeySpec(base, 'ro-ro.json').required.has('days_few')).toBe(true)
  })

  it('allows but does not require extra forms for locales not yet complete', () => {
    const spec = localeKeySpec(base, 'fr-fr.json')
    expect(spec.required.has('days_many')).toBe(false)
    expect(spec.allowed.has('days_many')).toBe(true)
  })

  it('rejects plural forms the language does not use', () => {
    const spec = localeKeySpec(base, 'de-de.json')
    expect(spec.allowed.has('days_few')).toBe(false)
    expect(spec.allowed.has('chat.lane_few')).toBe(false)
  })
})

describe('localeOnlyPluralSiblings', () => {
  it('removes locale-only forms together with the English _other key', () => {
    expect(localeOnlyPluralSiblings('days_other')).toEqual(['days_zero', 'days_two', 'days_few', 'days_many'])
    expect(localeOnlyPluralSiblings('days_one')).toEqual([])
  })
})

describe('Polish renderer catalog', () => {
  it('resolves every plural count to Polish text instead of the English fallback', async () => {
    const read = (name: string) =>
      JSON.parse(fs.readFileSync(path.join(__dirname, '../../src/renderer/i18n/locales', name), 'utf-8'))
    const i18n = createInstance()
    await i18n.init({
      lng: 'pl-PL',
      fallbackLng: 'en-US',
      keySeparator: false,
      resources: { 'pl-PL': { translation: read('pl-pl.json') }, 'en-US': { translation: read('en-us.json') } }
    })

    expect(i18n.t('settings.data.trash.retention.days', { count: 1 })).toBe('1 dzień')
    expect(i18n.t('settings.data.trash.retention.days', { count: 30 })).toBe('30 dni')
    expect(i18n.t('message.tools.units.file', { count: 3 })).toBe('3 pliki')
    expect(i18n.t('message.tools.units.file', { count: 12 })).toBe('12 plików')
  })
})

describe('Czech and Romanian renderer catalogs', () => {
  const read = (name: string) =>
    JSON.parse(fs.readFileSync(path.join(__dirname, '../../src/renderer/i18n/locales', name), 'utf-8'))

  it('resolves every Czech plural count to Czech text', async () => {
    const i18n = createInstance()
    await i18n.init({
      lng: 'cs-CZ',
      fallbackLng: 'en-US',
      keySeparator: false,
      resources: { 'cs-CZ': { translation: read('cs-cz.json') }, 'en-US': { translation: read('en-us.json') } }
    })

    expect(i18n.t('settings.data.trash.retention.days', { count: 3 })).toBe('3 dny')
    expect(i18n.t('settings.data.trash.retention.days', { count: 5 })).toBe('5 dní')
    expect(i18n.t('message.tools.units.file', { count: 2 })).toBe('2 soubory')
  })

  it('uses the Romanian "de" form from 20 up', async () => {
    const i18n = createInstance()
    await i18n.init({
      lng: 'ro-RO',
      fallbackLng: 'en-US',
      keySeparator: false,
      resources: { 'ro-RO': { translation: read('ro-ro.json') }, 'en-US': { translation: read('en-us.json') } }
    })

    expect(i18n.t('message.tools.units.file', { count: 3 })).toBe('3 fișiere')
    expect(i18n.t('message.tools.units.file', { count: 20 })).toBe('20 de fișiere')
    expect(i18n.t('message.tools.units.file', { count: 101 })).toBe('101 fișiere')
  })
})

describe('Russian renderer catalog', () => {
  it('resolves every plural count to Russian text instead of the English fallback', async () => {
    const read = (name: string) =>
      JSON.parse(fs.readFileSync(path.join(__dirname, '../../src/renderer/i18n/locales', name), 'utf-8'))
    const i18n = createInstance()
    await i18n.init({
      lng: 'ru-RU',
      fallbackLng: 'en-US',
      keySeparator: false,
      resources: { 'ru-RU': { translation: read('ru-ru.json') }, 'en-US': { translation: read('en-us.json') } }
    })

    expect(i18n.t('settings.data.trash.retention.days', { count: 1 })).toBe('1 день')
    expect(i18n.t('settings.data.trash.retention.days', { count: 3 })).toBe('3 дня')
    expect(i18n.t('settings.data.trash.retention.days', { count: 30 })).toBe('30 дней')
    expect(i18n.t('message.tools.units.file', { count: 21 })).toBe('21 файл')
    expect(i18n.t('message.tools.units.file', { count: 12 })).toBe('12 файлов')
  })
})
