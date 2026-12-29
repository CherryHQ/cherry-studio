import { readdirSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { settingsMenu } from '@renderer/components/settingsMenu'
import enUS from '@renderer/i18n/locales/en-us.json'
import frFR from '@renderer/i18n/locales/fr-fr.json'
import koKR from '@renderer/i18n/locales/ko-kr.json'
import ptPT from '@renderer/i18n/locales/pt-pt.json'
import zhCN from '@renderer/i18n/locales/zh-cn.json'

import { settingsSearchSections } from '../aggregate'
import { extensionsSearchSections } from '../extensionsSearch'
import { rankEntries } from '../searchEngine'
import { getSettingDomId } from '../types'

/** Resolves a dotted i18n key. Catalogs are flat (#19143): the dotted path is
 *  the literal key. The nested walk stays as a fallback for pre-flattened
 *  revisions so the guard keeps working across the transition window. */
function lookup(locale: unknown, key: string): unknown {
  if (locale != null && typeof locale === 'object' && key in (locale as Record<string, unknown>)) {
    return (locale as Record<string, unknown>)[key]
  }
  return key.split('.').reduce<unknown>((node, part) => {
    if (node != null && typeof node === 'object') return (node as Record<string, unknown>)[part]
    return undefined
  }, locale)
}

/** Every *.search.ts the aggregator would glob — drift must fail here, not silently */
const globbedSearchModules = import.meta.glob<{ route?: unknown }>('../../**/*.search.ts', { eager: true })

const SCAN_ROOTS = [resolve('src/renderer/pages/settings'), resolve('src/renderer/components/chat/settings')]

/** Collects literal `id="setting-…"` / `'setting-…'` strings plus `id={`setting-…-${` dynamic prefixes */
function collectAnchorIds(root: string, literals: Set<string>, dynamicPrefixes: Set<string>) {
  for (const name of readdirSync(root)) {
    const full = resolve(root, name)
    if (statSync(full).isDirectory()) {
      if (name === '__tests__') continue
      collectAnchorIds(full, literals, dynamicPrefixes)
    } else if (/\.tsx?$/.test(name)) {
      const src = readFileSync(full, 'utf8')
      for (const m of src.matchAll(/['"](setting-[a-z0-9-]+)['"]/g)) literals.add(m[1])
      for (const m of src.matchAll(/id=\{`(setting-[a-z0-9-]+)-\$\{/g)) dynamicPrefixes.add(m[1])
    }
  }
}

const literalAnchorIds = new Set<string>()
const dynamicAnchorPrefixes = new Set<string>()
for (const root of SCAN_ROOTS) collectAnchorIds(root, literalAnchorIds, dynamicAnchorPrefixes)

const anchorExists = (domId: string) =>
  literalAnchorIds.has(domId) || [...dynamicAnchorPrefixes].some((prefix) => domId.startsWith(`${prefix}-`))

describe('settings search index', () => {
  it('exposes one searchable section per menu entry, in menu order', () => {
    expect(settingsSearchSections.map((s) => s.route)).toEqual(settingsMenu.map((m) => m.route))
    expect(settingsSearchSections.map((s) => s.sectionTitleKey)).toEqual(settingsMenu.map((m) => m.titleKey))
  })

  it('has every menu title resolvable in zh-cn and en-us', () => {
    for (const item of settingsMenu) {
      expect(lookup(zhCN, item.titleKey), `zh-cn missing ${item.titleKey}`).toBeTruthy()
      expect(lookup(enUS, item.titleKey), `en-us missing ${item.titleKey}`).toBeTruthy()
    }
  })

  it('registers every globbed *.search.ts module under a menu route (a route typo must fail)', () => {
    const files = Object.keys(globbedSearchModules)
    // Guard the guard: a broken glob would otherwise pass vacuously
    expect(files.length).toBeGreaterThanOrEqual(5)
    const menuRoutes = new Set(settingsMenu.map((m) => m.route))
    for (const [file, mod] of Object.entries(globbedSearchModules)) {
      expect(mod.route, `${file} must export a route string`).toBeTypeOf('string')
      expect(menuRoutes.has(mod.route as string), `${file} route "${mod.route}" is not in the menu`).toBe(true)
    }
  })

  it('has unique leaf dom ids and locale-resolvable keys', () => {
    const domIds = new Set<string>()
    for (const section of settingsSearchSections) {
      for (const entry of section.entries) {
        expect(entry.anchorId, `${section.route} anchorId must be kebab-case`).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/)
        expect(lookup(zhCN, entry.titleKey), `zh-cn missing ${entry.titleKey}`).toBeTruthy()
        expect(lookup(enUS, entry.titleKey), `en-us missing ${entry.titleKey}`).toBeTruthy()
        for (const key of [entry.descriptionKey, entry.groupKey]) {
          if (!key) continue
          expect(lookup(zhCN, key), `zh-cn missing ${key}`).toBeTruthy()
          expect(lookup(enUS, key), `en-us missing ${key}`).toBeTruthy()
        }
        const domId = getSettingDomId(entry.route ?? section.route, entry.anchorId)
        // auth- entries flash the provider page's dynamic section
        // setting-provider-auth-<providerId> — a mismatched tail (e.g. a brand
        // name diverging from the real provider id) silently kills the scroll.
        if (entry.anchorId.startsWith('auth-') && entry.providerId) {
          expect(entry.anchorId, `${entry.anchorId} must end with its providerId`).toBe(`auth-${entry.providerId}`)
        }
        expect(domIds.has(domId), `duplicate dom id ${domId}`).toBe(false)
        domIds.add(domId)
      }
    }
  })

  it('every indexed focus id exists as an anchor in the settings TSX (dead anchors must fail)', () => {
    // Guard the guard: the scan must have found the hand-written anchors
    expect(literalAnchorIds.size).toBeGreaterThan(50)
    for (const section of settingsSearchSections) {
      for (const entry of section.entries) {
        const domId = getSettingDomId(entry.route ?? section.route, entry.anchorId)
        expect(anchorExists(domId), `no JSX anchor found for ${domId}`).toBe(true)
      }
    }
  })

  it.each([
    { locale: enUS, language: 'en-US', query: 'Interface language' },
    { locale: zhCN, language: 'zh-CN', query: '界面语言' }
  ])('finds the interface language on General settings for $language', ({ locale, query }) => {
    const t = (key: string) => String(lookup(locale, key) ?? key)
    const results = rankEntries(query, settingsSearchSections, t)
    expect(results).toContainEqual(
      expect.objectContaining({ route: '/settings/general', focusId: 'setting-general-display-language' })
    )
    expect(results).not.toContainEqual(
      expect.objectContaining({ route: '/settings/appearance', focusId: 'setting-appearance-display-language' })
    )
  })

  it.each([
    { locale: enUS, language: 'en-US' },
    { locale: zhCN, language: 'zh-CN' }
  ])('finds the browser start page row by its translated title in $language', ({ locale }) => {
    const t = (key: string) => String(lookup(locale, key) ?? key)
    expect(rankEntries(t('settings.browser.startPage'), settingsSearchSections, t)).toContainEqual(
      expect.objectContaining({ route: '/settings/browser', focusId: 'setting-browser-start-page' })
    )
  })

  it.each([
    { locale: frFR, query: frFR['settings.labs.tab_style.floating'] },
    { locale: frFR, query: frFR['settings.labs.tab_style.connected'] },
    { locale: frFR, query: frFR['settings.labs.tab_style'] },
    { locale: ptPT, query: ptPT['settings.labs.tab_style.floating'] },
    { locale: ptPT, query: ptPT['settings.labs.tab_style.connected'] },
    { locale: zhCN, query: zhCN['settings.labs.tab_style.floating'] },
    { locale: zhCN, query: zhCN['settings.labs.tab_style.connected'] }
  ])('finds the Labs tab style setting for "$query"', ({ locale, query }) => {
    const t = (key: string) => String(lookup(locale, key) ?? key)
    const tEn = (key: string) => String(lookup(enUS, key) ?? key)
    expect(rankEntries(query, settingsSearchSections, t, tEn)).toContainEqual(
      expect.objectContaining({
        route: '/settings/labs',
        focusId: 'setting-labs-tab-style',
        title: locale['settings.labs.tab_style'],
        breadcrumb: [locale['settings.labs.title']]
      })
    )
  })

  it.each([
    ['cloned repos', 'repos'],
    ['git worktree', 'worktrees']
  ])('opens the inventory matching %s', (query, view) => {
    const t = (key: string) => String(lookup(enUS, key) ?? key)
    expect(rankEntries(query, settingsSearchSections, t)).toContainEqual(
      expect.objectContaining({
        route: '/settings/data',
        panel: 'local_storage',
        view,
        focusId: 'setting-data-local-storage-' + view
      })
    )
  })

  it.each([
    { locale: enUS, query: 'Default HTML artifact view' },
    { locale: zhCN, query: 'HTML 作品默认视图' }
  ])('finds the HTML default view by "$query"', ({ locale, query }) => {
    const t = (key: string) => String(lookup(locale, key) ?? key)
    expect(rankEntries(query, settingsSearchSections, t)).toContainEqual(
      expect.objectContaining({
        route: '/settings/appearance',
        focusId: 'setting-appearance-html-artifact-default-view'
      })
    )
  })

  it.each([
    { locale: enUS, language: 'en-US', query: 'Scroll to the latest message on send' },
    { locale: zhCN, language: 'zh-CN', query: '发送后滚动到最新消息' }
  ])('finds the send-scroll setting in $language', ({ locale, query }) => {
    const t = (key: string) => String(lookup(locale, key) ?? key)
    expect(rankEntries(query, settingsSearchSections, t)).toContainEqual(
      expect.objectContaining({
        route: '/settings/appearance',
        focusId: 'setting-appearance-scroll-to-bottom-on-send',
        title: t('settings.messages.scroll_to_bottom_on_send.label'),
        description: t('settings.messages.scroll_to_bottom_on_send.hint')
      })
    )
  })

  it.each([
    { locale: enUS, language: 'en-US', query: 'Expand long user messages by default' },
    { locale: zhCN, language: 'zh-CN', query: '默认展开长用户消息' },
    { locale: enUS, language: 'en-US', query: 'Messages you manually expand or collapse' }
  ])('finds the long user message preference for $language query "$query"', ({ locale, query }) => {
    const t = (key: string) => String(lookup(locale, key) ?? key)
    const result = rankEntries(query, settingsSearchSections, t).find(
      (entry) => entry.focusId === 'setting-appearance-user-message-default-expanded'
    )

    expect(result).toMatchObject({
      route: '/settings/appearance',
      title: t('settings.messages.user_content.default_expanded.label'),
      description: t('settings.messages.user_content.default_expanded.hint')
    })
  })

  it.each([
    { locale: enUS, query: 'Tool approval wait timeout', focusId: 'setting-general-tool-approval-timeout' },
    { locale: zhCN, query: '工具审批等待超时', focusId: 'setting-general-tool-approval-timeout' },
    { locale: enUS, query: 'Stream idle timeout', focusId: 'setting-general-stream-idle-timeout' },
    { locale: zhCN, query: '流空闲超时', focusId: 'setting-general-stream-idle-timeout' }
  ])('finds the runtime timeout setting for "$query"', ({ locale, query, focusId }) => {
    const t = (key: string) => String(lookup(locale, key) ?? key)
    expect(rankEntries(query, settingsSearchSections, t)).toContainEqual(
      expect.objectContaining({ route: '/settings/general', focusId })
    )
  })
})

// Chinese queries must hit their rows via aliases even under the en-US catalog:
// those titles contain no Chinese, so only an alias can match.
describe('settings search index aliases', () => {
  const tEnUs = (key: string) => {
    const text = lookup(enUS, key)
    return typeof text === 'string' ? text : key
  }
  /** Resolves an indexed row's focus id — honors per-entry route overrides */
  const focusIdOf = (anchorId: string) => {
    for (const section of settingsSearchSections) {
      const entry = section.entries.find((e) => e.anchorId === anchorId)
      if (entry) return getSettingDomId(entry.route ?? section.route, entry.anchorId)
    }
    throw new Error(`anchor ${anchorId} is not indexed`)
  }

  it.each([
    ['字体', 'use-serif-font'],
    ['衬线', 'use-serif-font'],
    ['serif', 'use-serif-font'],
    ['bubble', 'message-style'],
    ['bubble mode', 'message-style'],
    ['message style', 'message-style'],
    ['conversation bubbles', 'message-style'],
    ['serif font', 'use-serif-font'],
    ['message font', 'use-serif-font'],
    ['气泡', 'message-style'],
    ['气泡样式', 'message-style'],
    ['对话样式', 'message-style'],
    ['thinking', 'thought-auto-collapse'],
    ['思维链', 'thought-auto-collapse'],
    ['开机自启', 'launch-onboot'],
    ['恢复出厂', 'data-reset'],
    ['侧边栏', 'chat-list-position'],
    ['上下文数量', 'context-max-messages']
  ])('query "%s" hits the indexed row via alias', (query, anchorId) => {
    const focusIds = rankEntries(query, settingsSearchSections, tEnUs).map((r) => r.focusId)
    expect(focusIds).toContain(focusIdOf(anchorId))
  })
})

describe('Korean settings discovery', () => {
  it.each([
    ['언어', 'setting-general-display-language'],
    ['프록시', 'setting-general-proxy-mode'],
    ['자동시작', 'setting-general-launch-onboot'],
    ['proxy', 'setting-general-proxy-mode']
  ])('finds the setting for %s with a Korean interface', (query, focusId) => {
    const results = rankEntries(
      query,
      settingsSearchSections,
      (key) => String(lookup(koKR, key) ?? key),
      (key) => String(lookup(enUS, key) ?? key)
    )
    expect(results.some((result) => result.focusId === focusId)).toBe(true)
  })
})

describe('extensions search entries', () => {
  it('excludes MCP, Skills, and Plugins from settingsMenu while resolving them via extensionsSearchSections', () => {
    expect(settingsMenu.some((item) => /^\/settings\/(mcp|skills|plugins)/.test(item.route))).toBe(false)

    for (const section of extensionsSearchSections) {
      expect(lookup(zhCN, section.sectionTitleKey)).toBeTruthy()
      expect(lookup(enUS, section.sectionTitleKey)).toBeTruthy()
      for (const entry of section.entries) {
        expect(lookup(zhCN, entry.titleKey)).toBeTruthy()
        expect(lookup(enUS, entry.titleKey)).toBeTruthy()
      }
    }

    const tEn = (key: string) => String(lookup(enUS, key) ?? key)
    const mcpHits = rankEntries('mcp', extensionsSearchSections, tEn)
    expect(mcpHits[0]).toMatchObject({ route: '/app/marketplace/mcp' })

    const pluginHits = rankEntries('plugins', extensionsSearchSections, tEn)
    expect(pluginHits[0]).toMatchObject({ route: '/app/marketplace/plugins' })

    const skillHits = rankEntries('skills', extensionsSearchSections, tEn)
    expect(skillHits[0]).toMatchObject({ route: '/app/marketplace/skills' })

    const sourceHits = rankEntries('sources', extensionsSearchSections, tEn)
    expect(sourceHits[0]).toMatchObject({ route: '/app/marketplace/sources' })
  })
})
