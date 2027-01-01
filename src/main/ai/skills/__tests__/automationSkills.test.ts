import { afterEach, describe, expect, it, vi } from 'vitest'

import * as builtinAgentPlugins from '@main/services/plugins/builtinAgentPlugins'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'

import { isAutomationSkillAvailable } from '../automationSkills'
import { filterSessionEnabledSkills } from '../sessionSkills'

describe('automation skill capability routing', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('exposes only the enabled surface without removing unrelated or user-owned skills', () => {
    const skills = [
      { source: 'builtin', folderName: 'cherry-browser' },
      { source: 'builtin', folderName: 'cherry-computer' },
      { source: 'builtin', folderName: 'cherry-agent-collaboration' },
      { source: 'local', folderName: 'cherry-computer' }
    ] as const
    const available = skills.filter((skill) => isAutomationSkillAvailable(skill, { browser: true, computer: false }))
    expect(available).toEqual([skills[0], skills[2], skills[3]])
    expect(skills.filter((skill) => isAutomationSkillAvailable(skill, { browser: false, computer: false }))).toEqual([
      skills[2],
      skills[3]
    ])
  })

  it('converges session-time skill filtering across automation preferences, channelLinked, and headless', () => {
    const skills = [
      { id: '1', source: 'builtin', folderName: 'cherry-browser', isEnabled: true },
      { id: '2', source: 'builtin', folderName: 'cherry-computer', isEnabled: true },
      { id: '3', source: 'builtin', folderName: 'cherry-schedules', isEnabled: true },
      { id: '4', source: 'local', folderName: 'custom-disabled', isEnabled: false }
    ] as unknown as InstalledSkill[]
    const agent = {
      id: 'agent-1',
      type: 'local' as const,
      configuration: {},
      disabledTools: [],
      localRuntime: { runtimeId: 'rt-1', providerId: 'p-1', presetId: 'codex', enabled: true, args: [], env: {} }
    }

    vi.spyOn(builtinAgentPlugins, 'automationPreferences').mockReturnValue({
      browserEnabled: true,
      computerUseEnabled: false
    })
    expect(filterSessionEnabledSkills(skills, agent, { channelLinked: false }).map((s) => s.folderName)).toEqual([
      'cherry-browser',
      'cherry-schedules'
    ])
    expect(filterSessionEnabledSkills(skills, agent, { channelLinked: true }).map((s) => s.folderName)).toEqual([
      'cherry-schedules'
    ])
    expect(
      filterSessionEnabledSkills(skills, agent, { channelLinked: false, headless: true }).map((s) => s.folderName)
    ).toEqual(['cherry-schedules'])
  })
})
