export const HY_MT3_BUNDLE_ID = 'hy-mt3-1.8b-q4_k_m' as const

/**
 * The languages Hy-MT3 was trained for, with the English and Chinese names its prompts use.
 * Keys are BCP 47 tags without the region. A tag with a script stands beside the usual script of that language.
 */
const HY_MT3_LANGUAGES = {
  af: ['Afrikaans', '南非荷兰语'],
  am: ['Amharic', '阿姆哈拉语'],
  ar: ['Arabic', '阿拉伯语'],
  as: ['Assamese', '阿萨姆语'],
  az: ['Azerbaijani', '阿塞拜疆语'],
  ba: ['Bashkir', '巴什基尔语'],
  be: ['Belarusian', '白俄罗斯语'],
  bg: ['Bulgarian', '保加利亚语'],
  bn: ['Bengali', '孟加拉语'],
  bo: ['Tibetan', '藏语'],
  ca: ['Catalan', '加泰罗尼亚语'],
  ceb: ['Cebuano', '宿务语'],
  ckb: ['Central Kurdish', '中库尔德语'],
  cs: ['Czech', '捷克语'],
  cy: ['Welsh', '威尔士语'],
  da: ['Danish', '丹麦语'],
  de: ['German', '德语'],
  el: ['Greek', '希腊语'],
  en: ['English', '英语'],
  eo: ['Esperanto', '世界语'],
  es: ['Spanish', '西班牙语'],
  et: ['Estonian', '爱沙尼亚语'],
  eu: ['Basque', '巴斯克语'],
  fa: ['Persian', '波斯语'],
  fi: ['Finnish', '芬兰语'],
  fil: ['Filipino', '菲律宾语'],
  fr: ['French', '法语'],
  ga: ['Irish', '爱尔兰语'],
  gd: ['Scottish Gaelic', '苏格兰盖尔语'],
  gl: ['Galician', '加利西亚语'],
  gu: ['Gujarati', '古吉拉特语'],
  he: ['Hebrew', '希伯来语'],
  hi: ['Hindi', '印地语'],
  hr: ['Croatian', '克罗地亚语'],
  ht: ['Haitian Creole', '海地克里奥尔语'],
  hu: ['Hungarian', '匈牙利语'],
  hy: ['Armenian', '亚美尼亚语'],
  id: ['Indonesian', '印尼语'],
  is: ['Icelandic', '冰岛语'],
  it: ['Italian', '意大利语'],
  ja: ['Japanese', '日语'],
  jv: ['Javanese', '爪哇语'],
  ka: ['Georgian', '格鲁吉亚语'],
  'kk-Arab': ['Arabic Kazakh', '阿拉伯字母哈萨克语'],
  kk: ['Cyrillic Kazakh', '西里尔哈萨克语'],
  km: ['Khmer', '高棉语'],
  kn: ['Kannada', '卡纳达语'],
  ko: ['Korean', '韩语'],
  ku: ['Kurdish', '库尔德语'],
  ky: ['Kyrgyz', '吉尔吉斯语'],
  lb: ['Luxembourgish', '卢森堡语'],
  lo: ['Lao', '老挝语'],
  lt: ['Lithuanian', '立陶宛语'],
  lv: ['Latvian', '拉脱维亚语'],
  mg: ['Malagasy', '马达加斯加语'],
  mk: ['Macedonian', '马其顿语'],
  ml: ['Malayalam', '马拉雅拉姆语'],
  'mn-Mong': ['Traditional Mongolian', '传统蒙古语'],
  mn: ['Cyrillic Mongolian', '西里尔蒙古语'],
  mr: ['Marathi', '马拉地语'],
  ms: ['Malay', '马来语'],
  mt: ['Maltese', '马耳他语'],
  my: ['Burmese', '缅甸语'],
  nb: ['Norwegian', '挪威语'],
  ne: ['Nepali', '尼泊尔语'],
  nl: ['Dutch', '荷兰语'],
  nn: ['Norwegian Nynorsk', '新挪威语'],
  or: ['Odia', '奥里亚语'],
  pa: ['Punjabi', '旁遮普语'],
  pl: ['Polish', '波兰语'],
  ps: ['Pashto', '普什图语'],
  pt: ['Portuguese', '葡萄牙语'],
  ro: ['Romanian', '罗马尼亚语'],
  ru: ['Russian', '俄语'],
  sa: ['Sanskrit', '梵语'],
  sd: ['Sindhi', '信德语'],
  si: ['Sinhala', '僧伽罗语'],
  sk: ['Slovak', '斯洛伐克语'],
  sl: ['Slovenian', '斯洛文尼亚语'],
  so: ['Somali', '索马里语'],
  sq: ['Albanian', '阿尔巴尼亚语'],
  sr: ['Serbian', '塞尔维亚语'],
  su: ['Sundanese', '巽他语'],
  sv: ['Swedish', '瑞典语'],
  sw: ['Swahili', '斯瓦希里语'],
  ta: ['Tamil', '泰米尔语'],
  te: ['Telugu', '泰卢固语'],
  tg: ['Tajik', '塔吉克语'],
  th: ['Thai', '泰语'],
  tk: ['Turkmen', '土库曼语'],
  tr: ['Turkish', '土耳其语'],
  tt: ['Tatar', '鞑靼语'],
  ug: ['Uyghur', '维吾尔语'],
  uk: ['Ukrainian', '乌克兰语'],
  ur: ['Urdu', '乌尔都语'],
  uz: ['Uzbek', '乌兹别克语'],
  vi: ['Vietnamese', '越南语'],
  war: ['Waray', '瓦瑞语'],
  yi: ['Yiddish', '意第绪语'],
  yue: ['Cantonese', '粤语'],
  'zh-Hant': ['Traditional Chinese', '繁体中文'],
  zh: ['Chinese', '中文']
} as const satisfies Record<string, readonly [english: string, chinese: string]>

export interface TranslationDirection {
  /** BCP 47 tags. */
  readonly from: string
  readonly to: string
}

export interface LocalTranslationModelFacts {
  readonly id: string
  readonly name: string
  readonly languages: Readonly<Record<string, readonly [english: string, chinese: string]>>
  /** Directions somebody measured with this file. The publisher states the others. */
  readonly measured: readonly TranslationDirection[]
}

export const LOCAL_TRANSLATION_MODELS: readonly LocalTranslationModelFacts[] = Object.freeze([
  Object.freeze({
    id: HY_MT3_BUNDLE_ID,
    name: 'Hy-MT3 1.8B',
    languages: Object.freeze(HY_MT3_LANGUAGES),
    measured: Object.freeze([
      { from: 'zh', to: 'en' },
      { from: 'en', to: 'zh' }
    ])
  })
])

/** Finds the model's own tag for a language, so `zh-TW` becomes `zh-Hant` and `en-GB` becomes `en`. */
export function translationLanguage(model: LocalTranslationModelFacts, tag: string): string | undefined {
  let locale: Intl.Locale
  try {
    locale = new Intl.Locale(tag).maximize()
  } catch {
    return undefined
  }
  const language = locale.language === 'no' ? 'nb' : locale.language
  return [`${language}-${locale.script}`, language].find((key) => Object.hasOwn(model.languages, key))
}
