import 'dayjs/locale/cs'
import 'dayjs/locale/de'
import 'dayjs/locale/el'
import 'dayjs/locale/es'
import 'dayjs/locale/fr'
import 'dayjs/locale/it'
import 'dayjs/locale/ja'
import 'dayjs/locale/ko'
import 'dayjs/locale/pl'
import 'dayjs/locale/pt'
import 'dayjs/locale/ro'
import 'dayjs/locale/ru'
import 'dayjs/locale/th'
import 'dayjs/locale/tr'
import 'dayjs/locale/vi'
import 'dayjs/locale/zh-cn'
import 'dayjs/locale/zh-tw'
import dayjs from 'dayjs'
import i18n from 'i18next'
import resourcesToBackend from 'i18next-resources-to-backend'
import { initReactI18next } from 'react-i18next'

import { loggerService } from '@logger'
import { preferenceService } from '@renderer/data/PreferenceService'
import type { LanguageVarious } from '@shared/data/preference/preferenceTypes'
import { defaultLanguage } from '@shared/utils/languages'

const logger = loggerService.withContext('I18N')

// Lazy locale-pack loaders. Each dynamic import() is emitted as its own async
// chunk, so a window entry bundles zero translation JSON up front — i18next pulls
// the current language (and the en-US fallback) on demand inside initI18n().
const localeLoaders = new Map(
  Object.entries({
    'en-US': () => import('./locales/en-us.json'),
    'zh-CN': () => import('./locales/zh-cn.json'),
    'zh-TW': () => import('./locales/zh-tw.json'),
    'cs-CZ': () => import('./locales/cs-cz.json'),
    'de-DE': () => import('./locales/de-de.json'),
    'el-GR': () => import('./locales/el-gr.json'),
    'es-ES': () => import('./locales/es-es.json'),
    'fr-FR': () => import('./locales/fr-fr.json'),
    'it-IT': () => import('./locales/it-it.json'),
    'ja-JP': () => import('./locales/ja-jp.json'),
    'ko-KR': () => import('./locales/ko-kr.json'),
    'pl-PL': () => import('./locales/pl-pl.json'),
    'pt-PT': () => import('./locales/pt-pt.json'),
    'ro-RO': () => import('./locales/ro-ro.json'),
    'ru-RU': () => import('./locales/ru-ru.json'),
    'th-TH': () => import('./locales/th-th.json'),
    'vi-VN': () => import('./locales/vi-vn.json'),
    'tr-TR': () => import('./locales/tr-tr.json')
  } satisfies Record<LanguageVarious, () => Promise<{ default: Record<string, string> }>>)
)

export const getLanguage = async () => {
  return (await preferenceService.get('app.language')) || navigator.language || defaultLanguage
}

export const getLanguageCode = async () => {
  return (await getLanguage()).split('-')[0]
}

// Map i18n language codes to dayjs locale codes
const dayjsLocaleMap = new Map(
  Object.entries({
    'en-US': 'en',
    'ja-JP': 'ja',
    'ko-KR': 'ko',
    'ru-RU': 'ru',
    'zh-CN': 'zh-cn',
    'zh-TW': 'zh-tw',
    'cs-CZ': 'cs',
    'de-DE': 'de',
    'el-GR': 'el',
    'es-ES': 'es',
    'fr-FR': 'fr',
    'it-IT': 'it',
    'pl-PL': 'pl',
    'pt-PT': 'pt',
    'ro-RO': 'ro',
    'th-TH': 'th',
    'vi-VN': 'vi',
    'tr-TR': 'tr'
  } satisfies Record<LanguageVarious, string>)
)

export const setDayjsLocale = (language: string) => {
  const dayjsLocale = dayjsLocaleMap.get(language) || 'en'
  dayjs.locale(dayjsLocale)
}

let initPromise: Promise<void> | null = null

const doInit = async (): Promise<void> => {
  // Resolve the language up front. A rejected lookup falls back rather than
  // rejecting init — the UI must still render (in the fallback language).
  const lng = await getLanguage().catch(() => defaultLanguage)

  await i18n
    .use(
      resourcesToBackend((language: string) => {
        const loader = localeLoaders.get(language)

        return loader ? loader() : Promise.reject(new Error(`No locale pack for "${language}"`))
      })
    )
    .use(initReactI18next)
    .init({
      lng,
      fallbackLng: defaultLanguage,
      // Load only the exact locale code (e.g. `zh-CN`), never the bare base
      // (`zh`), which has no pack and would trigger a doomed extra fetch.
      load: 'currentOnly',
      // Catalogs are flat: `settings.provider.title` is one literal key, not a path.
      keySeparator: false,
      // Drop i18next's internal setTimeout(0) so init settles without a
      // macrotask (keeps fake-timer tests deterministic). Renamed `initAsync`
      // in i18next v24, and the compat alias is removed in v26 — rename when
      // upgrading.
      initImmediate: false,
      interpolation: {
        escapeValue: false
      },
      saveMissing: true,
      missingKeyHandler: (_1, _2, key) => {
        logger.error(`Missing key: ${key}`)
      }
    })
}

/**
 * Initialize i18next once, lazily. Idempotent: concurrent and repeat callers all
 * await the same in-flight promise. Every window entry must `await initI18n()`
 * before rendering, because translation packs now load asynchronously.
 */
export const initI18n = (): Promise<void> => (initPromise ??= doInit())

export default i18n
