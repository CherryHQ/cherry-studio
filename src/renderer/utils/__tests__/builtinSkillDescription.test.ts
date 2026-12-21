import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'

import { createInstance } from 'i18next'
import { it, expect } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import ja from '@renderer/i18n/locales/ja-jp.json'
import zh from '@renderer/i18n/locales/zh-cn.json'

import {
  BUILTIN_SKILL_DESCRIPTION_KEYS,
  getSkillDescriptionForDisplay,
  getPluginSkillDescriptionForDisplay
} from '../builtinSkillDescription'

const folders = ['skills', 'code-cli-skills', 'builtin-agents/cherry-assistant/.claude/skills'].flatMap((dir) =>
  readdirSync(resolve('resources', dir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
)
const browser = { source: 'builtin', folderName: 'CHERRY-BROWSER', description: 'Original text' }
const i18n = createInstance()
await i18n.init({
  resources: { en: { translation: en }, zh: { translation: zh }, ja: { translation: ja } },
  fallbackLng: false,
  keySeparator: false
})

it('covers every shipped skill with English and Chinese summaries', () => {
  expect(Object.keys(BUILTIN_SKILL_DESCRIPTION_KEYS).sort()).toEqual([...folders].sort())
  for (const folder of folders) {
    const key = 'settings.skills.builtin.' + folder.replaceAll('-', '_') + '.description'
    expect(BUILTIN_SKILL_DESCRIPTION_KEYS[folder]).toBe(key)
    const english = (en as Record<string, string>)[key]
    expect(english.trim()).not.toBe('')
    expect(english).not.toMatch(/[\u4e00-\u9fff]/)
    expect((zh as Record<string, string>)[key]).toMatch(/[\u4e00-\u9fff]/)
  }
})

it.each([
  ['en', /Browser setting/, /OS permission/],
  ['zh', /浏览器.*设置/, /系统权限/],
  ['ja', /ブラウザー?.*設定/, /OS.*権限/]
] as const)('shows requirements and role descriptions in %s', (locale, setting, permission) => {
  const t = i18n.getFixedT(locale)
  expect(getSkillDescriptionForDisplay(browser, t)).toMatch(setting)
  expect(getSkillDescriptionForDisplay({ ...browser, folderName: 'cherry-computer' }, t)).toMatch(permission)
  expect(getPluginSkillDescriptionForDisplay(true, { id: 'ISSUE-REPORTER' }, t)).toContain('GitHub')
})

it.each(['marketplace', 'local', 'system', 'plugin'])('preserves a same-name %s skill', (source) => {
  expect(getSkillDescriptionForDisplay({ ...browser, source }, i18n.getFixedT('zh'))).toBe(browser.description)
})
it('preserves third-party plugin descriptions and falls back for unknown skills and missing translations', () => {
  const t = i18n.getFixedT('en')
  expect(getPluginSkillDescriptionForDisplay(false, { id: 'cherry-browser', description: 'Publisher' }, t)).toBe(
    'Publisher'
  )
  expect(getPluginSkillDescriptionForDisplay(true, { id: 'unknown' }, t)).toBeUndefined()
  expect(getSkillDescriptionForDisplay({ ...browser, folderName: 'unknown' }, t)).toBe(browser.description)
  expect(getSkillDescriptionForDisplay(browser, i18n.getFixedT('missing'))).toBe(browser.description)
})
