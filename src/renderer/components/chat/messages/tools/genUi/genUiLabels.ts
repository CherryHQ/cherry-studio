import type { TFunction } from 'i18next'

import { type GenUiIconName } from '@cherrystudio/gen-ui-protocol'
import type { GenUiLabels } from '@cherrystudio/ui/gen-ui'

// Literal keys, so the unused-key check can see each one.
const ICON_LABEL_KEYS: Record<GenUiIconName, string> = {
  success: 'message.genUi.icon.success',
  warning: 'message.genUi.icon.warning',
  error: 'message.genUi.icon.error',
  info: 'message.genUi.icon.info',
  help: 'message.genUi.icon.help',
  check: 'message.genUi.icon.check',
  cross: 'message.genUi.icon.cross',
  plus: 'message.genUi.icon.plus',
  minus: 'message.genUi.icon.minus',
  star: 'message.genUi.icon.star',
  heart: 'message.genUi.icon.heart',
  flag: 'message.genUi.icon.flag',
  bookmark: 'message.genUi.icon.bookmark',
  bell: 'message.genUi.icon.bell',
  'arrow-up': 'message.genUi.icon.arrow-up',
  'arrow-down': 'message.genUi.icon.arrow-down',
  'arrow-left': 'message.genUi.icon.arrow-left',
  'arrow-right': 'message.genUi.icon.arrow-right',
  'trend-up': 'message.genUi.icon.trend-up',
  'trend-down': 'message.genUi.icon.trend-down',
  calendar: 'message.genUi.icon.calendar',
  clock: 'message.genUi.icon.clock',
  location: 'message.genUi.icon.location',
  globe: 'message.genUi.icon.globe',
  home: 'message.genUi.icon.home',
  flight: 'message.genUi.icon.flight',
  car: 'message.genUi.icon.car',
  train: 'message.genUi.icon.train',
  hotel: 'message.genUi.icon.hotel',
  food: 'message.genUi.icon.food',
  person: 'message.genUi.icon.person',
  people: 'message.genUi.icon.people',
  mail: 'message.genUi.icon.mail',
  phone: 'message.genUi.icon.phone',
  chat: 'message.genUi.icon.chat',
  money: 'message.genUi.icon.money',
  cart: 'message.genUi.icon.cart',
  tag: 'message.genUi.icon.tag',
  gift: 'message.genUi.icon.gift',
  file: 'message.genUi.icon.file',
  folder: 'message.genUi.icon.folder',
  image: 'message.genUi.icon.image',
  link: 'message.genUi.icon.link',
  code: 'message.genUi.icon.code',
  book: 'message.genUi.icon.book',
  search: 'message.genUi.icon.search',
  settings: 'message.genUi.icon.settings',
  lock: 'message.genUi.icon.lock',
  sun: 'message.genUi.icon.sun',
  moon: 'message.genUi.icon.moon',
  cloud: 'message.genUi.icon.cloud',
  rain: 'message.genUi.icon.rain',
  snow: 'message.genUi.icon.snow',
  wind: 'message.genUi.icon.wind',
  temperature: 'message.genUi.icon.temperature',
  idea: 'message.genUi.icon.idea',
  lightning: 'message.genUi.icon.lightning',
  trophy: 'message.genUi.icon.trophy',
  target: 'message.genUi.icon.target'
}

/** What the UI announces, in the interface language; the model never writes these. */
export function genUiLabels(t: TFunction): GenUiLabels {
  const icons = Object.fromEntries(Object.entries(ICON_LABEL_KEYS).map(([name, key]) => [name, t(key)])) as Record<
    GenUiIconName,
    string
  >
  return { icons }
}
