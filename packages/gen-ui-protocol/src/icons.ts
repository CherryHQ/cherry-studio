/**
 * The Lucide icon, by its kebab-case name, that draws each icon name on Desktop and Mobile, so both
 * show the same glyph. A reader drawing with another icon set maps the names itself.
 */
const portable = {
  success: 'circle-check',
  warning: 'triangle-alert',
  error: 'circle-x',
  info: 'info',
  help: 'circle-question-mark',
  check: 'check',
  cross: 'x',
  plus: 'plus',
  minus: 'minus',
  star: 'star',
  heart: 'heart',
  flag: 'flag',
  bookmark: 'bookmark',
  bell: 'bell',
  'arrow-up': 'arrow-up',
  'arrow-down': 'arrow-down',
  'arrow-left': 'arrow-left',
  'arrow-right': 'arrow-right',
  'trend-up': 'trending-up',
  'trend-down': 'trending-down',
  calendar: 'calendar',
  clock: 'clock',
  location: 'map-pin',
  globe: 'globe',
  home: 'house',
  flight: 'plane',
  car: 'car',
  train: 'train-front',
  hotel: 'bed-double',
  food: 'utensils',
  person: 'user',
  people: 'users',
  mail: 'mail',
  phone: 'phone',
  chat: 'message-circle',
  money: 'banknote',
  cart: 'shopping-cart',
  tag: 'tag',
  gift: 'gift',
  file: 'file-text',
  folder: 'folder',
  image: 'image',
  link: 'link',
  code: 'code',
  book: 'book-open',
  search: 'search',
  settings: 'settings',
  lock: 'lock',
  sun: 'sun',
  moon: 'moon',
  cloud: 'cloud',
  rain: 'cloud-rain',
  snow: 'snowflake',
  wind: 'wind',
  temperature: 'thermometer',
  idea: 'lightbulb',
  lightning: 'zap',
  trophy: 'trophy',
  target: 'target'
} as const

export const baseIconNames = Object.keys(portable) as (keyof typeof portable)[]

// Preserve the published short names. New symbol hints use the reader's local icon names directly.
export const GEN_UI_LUCIDE_ICONS = {
  ...portable,
  dot: 'circle',
  'pull-request': 'git-pull-request',
  'create-pull-request': 'git-pull-request-create'
} as const
export type GenUiIconName = keyof typeof GEN_UI_LUCIDE_ICONS
export const GEN_UI_ICON_NAMES: readonly GenUiIconName[] = Object.keys(GEN_UI_LUCIDE_ICONS) as GenUiIconName[]
