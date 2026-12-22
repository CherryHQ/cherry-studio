import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import matter from 'gray-matter'
import i18n from 'i18next'
import { beforeAll, describe, expect, it } from 'vitest'

import { getBuiltinSkillDescription, getSkillDescriptionForDisplay } from '../builtinSkill'

const folders = ['resources/skills', 'resources/code-cli-skills'].flatMap((root) =>
  readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => ({ folderName: name, path: join(root, name, 'SKILL.md') }))
)

describe('built-in skill descriptions', () => {
  beforeAll(async () => {
    await i18n.loadLanguages(['en-US', 'zh-CN'])
  })

  it.each(folders)('shows the original English and a Chinese translation for $folderName', ({ folderName, path }) => {
    const { description } = matter(readFileSync(path, 'utf8')).data
    const key = `agent.skills.builtin.${folderName}.description`
    const skill = { source: 'builtin', folderName, description }
    expect(i18n.getResource('en-US', 'translation', key)).toBe(description)
    expect(getSkillDescriptionForDisplay(skill, i18n.getFixedT('en-US'))).toBe(description)
    const chinese = i18n.getResource('zh-CN', 'translation', key)
    expect(chinese).toMatch(/\p{Script=Han}/u)
    expect(getSkillDescriptionForDisplay(skill, i18n.getFixedT('zh-CN'))).toBe(chinese)
  })

  it('keeps custom descriptions even when the folder matches a built-in skill', () => {
    const skill = { source: 'local', folderName: 'cherry-agent-management', description: 'My custom workflow' }
    expect(getSkillDescriptionForDisplay(skill, i18n.getFixedT('zh-CN'))).toBe(skill.description)
  })

  it('preserves missing descriptions and falls back for unknown built-ins', () => {
    const t = i18n.getFixedT('zh-CN')
    expect(getBuiltinSkillDescription('cherry-agent-management', undefined, t)).toBeUndefined()
    expect(getBuiltinSkillDescription('unknown-skill', 'Original description', t)).toBe('Original description')
  })
})
