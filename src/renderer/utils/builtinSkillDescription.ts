import type { TFunction } from 'i18next'

import type { InstalledSkill } from '@shared/data/types/agent'

export const BUILTIN_SKILL_DESCRIPTION_KEYS: Readonly<Record<string, string>> = {
  'cherry-agent-collaboration': 'settings.skills.builtin.cherry_agent_collaboration.description',
  'cherry-agent-management': 'settings.skills.builtin.cherry_agent_management.description',
  'cherry-assistant-guide': 'settings.skills.builtin.cherry_assistant_guide.description',
  'cherry-browser': 'settings.skills.builtin.cherry_browser.description',
  'cherry-cli-manager': 'settings.skills.builtin.cherry_cli_manager.description',
  'cherry-computer': 'settings.skills.builtin.cherry_computer.description',
  'cherry-doctor': 'settings.skills.builtin.cherry_doctor.description',
  'cherry-knowledge-base': 'settings.skills.builtin.cherry_knowledge_base.description',
  'cherry-notifications': 'settings.skills.builtin.cherry_notifications.description',
  'cherry-schedules': 'settings.skills.builtin.cherry_schedules.description',
  'cherry-skill-marketplace': 'settings.skills.builtin.cherry_skill_marketplace.description',
  'cherry-studio-feedback': 'settings.skills.builtin.cherry_studio_feedback.description',
  'cherry-web-search': 'settings.skills.builtin.cherry_web_search.description',
  'claude-automation-recommender': 'settings.skills.builtin.claude_automation_recommender.description',
  'code-mate-antigravity': 'settings.skills.builtin.code_mate_antigravity.description',
  'code-mate-deepseek-harness': 'settings.skills.builtin.code_mate_deepseek_harness.description',
  'code-mate-github-copilot': 'settings.skills.builtin.code_mate_github_copilot.description',
  'code-mate-hermes': 'settings.skills.builtin.code_mate_hermes.description',
  'code-mate-kimi-code': 'settings.skills.builtin.code_mate_kimi_code.description',
  'code-mate-minimax-code': 'settings.skills.builtin.code_mate_minimax_code.description',
  'code-mate-omp': 'settings.skills.builtin.code_mate_omp.description',
  'code-mate-openclaw': 'settings.skills.builtin.code_mate_openclaw.description',
  'code-mate-pi': 'settings.skills.builtin.code_mate_pi.description',
  'code-mate-qoder': 'settings.skills.builtin.code_mate_qoder.description',
  'code-mate-qwen-code': 'settings.skills.builtin.code_mate_qwen_code.description',
  'faq-collector': 'settings.skills.builtin.faq_collector.description',
  'find-skills': 'settings.skills.builtin.find_skills.description',
  'issue-reporter': 'settings.skills.builtin.issue_reporter.description',
  'office-transform': 'settings.skills.builtin.office_transform.description',
  'skill-creator': 'settings.skills.builtin.skill_creator.description',
  'skills-manager': 'settings.skills.builtin.skills_manager.description'
}

export function getSkillDescriptionForDisplay(
  skill: Pick<InstalledSkill, 'source' | 'folderName' | 'description'>,
  t: TFunction
): string {
  return (
    getPluginSkillDescriptionForDisplay(
      skill.source === 'builtin',
      { id: skill.folderName, description: skill.description ?? '' },
      t
    ) ?? ''
  )
}

export function getPluginSkillDescriptionForDisplay(
  pluginBuiltin: boolean,
  skill: { id: string; description?: string },
  t: TFunction
): string | undefined {
  if (!pluginBuiltin) return skill.description
  const id = skill.id.toLowerCase()
  if (!Object.hasOwn(BUILTIN_SKILL_DESCRIPTION_KEYS, id)) return skill.description
  return t(BUILTIN_SKILL_DESCRIPTION_KEYS[id], { defaultValue: skill.description ?? '' })
}
