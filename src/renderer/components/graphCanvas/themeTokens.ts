import type { GraphThemePalette } from './types'

const FALLBACK_TOKENS = {
  background: '#ffffff',
  backgroundSubtle: '#f5f5f5',
  card: '#ffffff',
  cardForeground: '#171717',
  muted: '#f5f5f5',
  mutedForeground: '#525252',
  foreground: '#171717',
  foregroundTertiary: '#737373',
  border: '#e5e5e5',
  borderSubtle: '#efefef',
  borderStrong: '#d4d4d4',
  borderSelected: '#2563eb',
  primary: '#2563eb',
  primaryForeground: '#ffffff',
  ring: '#2563eb',
  success: '#16a34a',
  successSubtle: '#f0fdf4',
  successBorder: '#86efac',
  info: '#2563eb',
  infoSubtle: '#eff6ff',
  infoBorder: '#93c5fd',
  warning: '#d97706',
  warningSubtle: '#fffbeb',
  warningBorder: '#fcd34d',
  error: '#dc2626',
  errorSubtle: '#fef2f2',
  errorBorder: '#fca5a5',
  fontSans: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  fontMono: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
} as const

const CSS_VAR_MAP: Readonly<Record<keyof typeof FALLBACK_TOKENS, string>> = {
  background: '--background',
  backgroundSubtle: '--background-subtle',
  card: '--card',
  cardForeground: '--card-foreground',
  muted: '--muted',
  mutedForeground: '--muted-foreground',
  foreground: '--foreground',
  foregroundTertiary: '--foreground-tertiary',
  border: '--border',
  borderSubtle: '--border-subtle',
  borderStrong: '--border-strong',
  borderSelected: '--border-selected',
  primary: '--primary',
  primaryForeground: '--primary-foreground',
  ring: '--ring',
  success: '--success',
  successSubtle: '--success-subtle',
  successBorder: '--success-border',
  info: '--info',
  infoSubtle: '--info-subtle',
  infoBorder: '--info-border',
  warning: '--warning',
  warningSubtle: '--warning-subtle',
  warningBorder: '--warning-border',
  error: '--error',
  errorSubtle: '--error-subtle',
  errorBorder: '--error-border',
  fontSans: '--font-family',
  fontMono: '--font-mono'
}

const CSS_VAR_PATTERN = /^var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([^)]+))?\)$/u

function readCssToken(style: CSSStyleDeclaration | null, name: string, fallback: string): string {
  const value = style?.getPropertyValue(name).trim()
  return value || fallback
}

export function resolveGraphThemePalette(element: HTMLElement | null): GraphThemePalette {
  const style = element && typeof window !== 'undefined' ? window.getComputedStyle(element) : null
  const tokenCache = new Map<string, string>()

  const getToken = (key: keyof typeof FALLBACK_TOKENS): string => {
    const cssVar = CSS_VAR_MAP[key]
    const resolved = readCssToken(style, cssVar, FALLBACK_TOKENS[key])
    tokenCache.set(cssVar, resolved)
    return resolved
  }

  const resolveColor = (raw: string): string => {
    const trimmed = raw.trim()
    if (!trimmed) return FALLBACK_TOKENS.border

    const match = CSS_VAR_PATTERN.exec(trimmed)
    if (!match) return trimmed

    const [, varName, fallback] = match
    const cached = tokenCache.get(varName)
    if (cached) return cached

    const computed = style?.getPropertyValue(varName).trim()
    const value = computed || fallback?.trim() || FALLBACK_TOKENS.border
    tokenCache.set(varName, value)
    return value
  }

  return {
    background: getToken('background'),
    backgroundSubtle: getToken('backgroundSubtle'),
    card: getToken('card'),
    cardForeground: getToken('cardForeground'),
    muted: getToken('muted'),
    mutedForeground: getToken('mutedForeground'),
    foreground: getToken('foreground'),
    foregroundTertiary: getToken('foregroundTertiary'),
    border: getToken('border'),
    borderSubtle: getToken('borderSubtle'),
    borderStrong: getToken('borderStrong'),
    borderSelected: getToken('borderSelected'),
    primary: getToken('primary'),
    primaryForeground: getToken('primaryForeground'),
    ring: getToken('ring'),
    success: getToken('success'),
    successSubtle: getToken('successSubtle'),
    successBorder: getToken('successBorder'),
    info: getToken('info'),
    infoSubtle: getToken('infoSubtle'),
    infoBorder: getToken('infoBorder'),
    warning: getToken('warning'),
    warningSubtle: getToken('warningSubtle'),
    warningBorder: getToken('warningBorder'),
    error: getToken('error'),
    errorSubtle: getToken('errorSubtle'),
    errorBorder: getToken('errorBorder'),
    fontSans: getToken('fontSans'),
    fontMono: getToken('fontMono'),
    resolveColor
  }
}

export function observeGraphThemeChanges(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}

  const root = document.documentElement
  const observer = new MutationObserver(() => onChange())
  observer.observe(root, {
    attributes: true,
    attributeFilter: ['class', 'style', 'data-theme', 'theme-mode']
  })

  const mediaQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
  const handleMediaChange = () => onChange()
  mediaQuery?.addEventListener?.('change', handleMediaChange)

  return () => {
    observer.disconnect()
    mediaQuery?.removeEventListener?.('change', handleMediaChange)
  }
}
