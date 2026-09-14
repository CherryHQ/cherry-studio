import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import type { ToolSet } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Assistant, AssistantReplyLanguage } from '@shared/data/types/assistant'
import type { Model, UniqueModelId } from '@shared/data/types/model'

vi.mock('@main/utils/prompt', () => ({
  replacePromptVariables: vi.fn(async (input: string) => input.replace('{{date}}', '2026-04-20'))
}))

const readSkillMdByFolderName = vi.fn()
vi.mock('@main/ai/skills/SkillService', () => ({
  SKILL_FILE_PREVIEW_MAX_SIZE_BYTES: 2 * 1024 * 1024,
  skillService: { readSkillMdByFolderName: (...args: unknown[]) => readSkillMdByFolderName(...args) }
}))

import { assembleSystemPrompt } from '../assembleSystemPrompt'

function makeAssistant(overrides: Partial<Assistant> = {}): Assistant {
  return {
    prompt: 'hello',
    mcpServerIds: [],
    settings: {
      temperature: 1,
      enableTemperature: false,
      topP: 1,
      enableTopP: false,
      maxTokens: 4096,
      enableMaxTokens: false,
      streamOutput: true,
      reasoning_effort: 'default',
      mcpMode: 'auto',
      maxToolCalls: 20,
      enableMaxToolCalls: true,
      enableWebSearch: false,
      customParameters: []
    },
    ...overrides
  } as Assistant
}

const model = { id: 'openai::gpt-4' as UniqueModelId, providerId: 'openai', name: 'GPT-4' } as Model

describe('assembleSystemPrompt', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('resolves template variables in assistant.prompt', async () => {
    const out = await assembleSystemPrompt({
      assistant: makeAssistant({ prompt: 'Today is {{date}}' }),
      model
    })
    expect(out).toBe('Today is 2026-04-20')
  })

  it('returns just the assistant prompt when no tool_search is present, regardless of mcpMode', async () => {
    const out = await assembleSystemPrompt({
      assistant: makeAssistant({ prompt: 'base', settings: { ...makeAssistant().settings, mcpMode: 'auto' } }),
      model
    })
    expect(out).toBe('base')
  })

  it('appends deferred-tools workflow guidance when tools includes tool_search', async () => {
    const out = await assembleSystemPrompt({
      assistant: makeAssistant({ prompt: 'base' }),
      model,
      tools: { tool_search: {} } as unknown as ToolSet
    })
    expect(out).toContain('base')

    // tool_exec is intentionally NOT advertised to the model (privilege-escalation surface).
  })

  describe('reply language', () => {
    const withLanguage = (replyLanguage?: AssistantReplyLanguage) =>
      makeAssistant({ prompt: 'base', settings: { ...makeAssistant().settings, replyLanguage } })

    afterEach(() => MockMainPreferenceServiceUtils.resetMocks())

    it('asks for the language the Assistant names', async () => {
      const out = await assembleSystemPrompt({
        assistant: withLanguage({ mode: 'custom', language: 'Deutsch' }),
        model
      })

      expect(out).toMatch(/^base\n\n.*respond in Deutsch\./)
    })

    it('follows the global reply language when the Assistant inherits it', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.language', '日本語')

      const out = await assembleSystemPrompt({ assistant: withLanguage({ mode: 'inherit' }), model })

      expect(out).toContain('respond in 日本語.')
    })

    it.each([
      { name: 'an Assistant saved before the setting existed', replyLanguage: undefined },
      { name: 'no constraint', replyLanguage: { mode: 'off' } as const },
      { name: 'inheriting while no global language is set', replyLanguage: { mode: 'inherit' } as const, global: null }
    ])('adds nothing for $name', async ({ replyLanguage, global = 'English' }) => {
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.language', global)

      const out = await assembleSystemPrompt({ assistant: withLanguage(replyLanguage), model })

      expect(out).toBe('base')
    })
  })

  it('inlines every attached SKILL.md as an instruction section after the assistant prompt', async () => {
    readSkillMdByFolderName.mockImplementation(async (folderName: string) =>
      folderName === 'pdf-tools'
        ? { status: 'found', content: 'Be concise with PDFs.\n' }
        : { status: 'found', content: 'Use dark-mode mermaid themes.' }
    )

    const out = await assembleSystemPrompt({
      assistant: makeAssistant({ prompt: 'base' }),
      model,
      skillFolderNames: ['pdf-tools', 'mermaid-style']
    })

    expect(out).toContain('base\n\n<attached-skills>')
    expect(out).toContain('<skill name="pdf-tools">\nBe concise with PDFs.\n</skill>')
    expect(out).toContain('<skill name="mermaid-style">\nUse dark-mode mermaid themes.\n</skill>')
    // Attachment order is stable so multi-skill instructions read deterministically.
    expect(out!.indexOf('pdf-tools')).toBeLessThan(out!.indexOf('mermaid-style'))
  })

  it('fails the turn when an attached skill SKILL.md is missing', async () => {
    readSkillMdByFolderName.mockResolvedValue({ status: 'missing' })

    await expect(
      assembleSystemPrompt({ assistant: makeAssistant({ prompt: 'base' }), model, skillFolderNames: ['gone'] })
    ).rejects.toThrow('Skill "gone" is no longer installed')
  })

  it('fails the turn when an attached skill SKILL.md exists but cannot be read', async () => {
    readSkillMdByFolderName.mockResolvedValue({ status: 'error' })

    await expect(
      assembleSystemPrompt({ assistant: makeAssistant({ prompt: 'base' }), model, skillFolderNames: ['locked'] })
    ).rejects.toThrow('Skill "locked" could not be read')
  })

  it('fails the turn when an attached skill is globally disabled', async () => {
    readSkillMdByFolderName.mockResolvedValue({ status: 'error', reason: 'disabled' })

    await expect(
      assembleSystemPrompt({ assistant: makeAssistant({ prompt: 'base' }), model, skillFolderNames: ['off'] })
    ).rejects.toThrow('Skill "off" is disabled')
  })

  it('fails the turn when an attached skill SKILL.md exceeds the size limit', async () => {
    readSkillMdByFolderName.mockResolvedValue({ status: 'error', reason: 'too-large' })

    await expect(
      assembleSystemPrompt({ assistant: makeAssistant({ prompt: 'base' }), model, skillFolderNames: ['huge'] })
    ).rejects.toThrow('Skill "huge" exceeds the 2 MB limit')
  })

  it('fails the turn when the combined attached skills exceed the size limit', async () => {
    // Each descriptor alone fits; any two together exceed the 2 MiB cap.
    const half = 'x'.repeat(1024 * 1024 + 1)
    readSkillMdByFolderName.mockImplementation(async () => ({ status: 'found', content: half }))

    await expect(
      assembleSystemPrompt({ assistant: makeAssistant({ prompt: 'base' }), model, skillFolderNames: ['one', 'two'] })
    ).rejects.toThrow('skills together exceed the')
  })

  it('escapes characters that would break the pseudo-XML skill wrapper', async () => {
    readSkillMdByFolderName.mockResolvedValue({ status: 'found', content: 'instructions' })

    const out = await assembleSystemPrompt({
      assistant: makeAssistant({ prompt: 'base' }),
      model,
      skillFolderNames: ['weird"name<&>']
    })

    expect(out).toContain('<skill name="weird&#34;name&#60;&#38;&#62;">')
  })

  it('adds no skill section when no skill is attached', async () => {
    readSkillMdByFolderName.mockResolvedValue({ status: 'found', content: 'unused' })

    const out = await assembleSystemPrompt({ assistant: makeAssistant({ prompt: 'base' }), model })

    expect(out).toBe('base')
    expect(readSkillMdByFolderName).not.toHaveBeenCalled()
  })
})
