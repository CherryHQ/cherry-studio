import { describe, expect, it } from 'vitest'

import {
  buildAttachedSkillPromptAppendix,
  expandAttachedSkillPrompt,
  extractSystemPromptText,
  isRuntimeMcpWireTool,
  normalizeRuntimeMcpToolName,
  type AttachedSkillDescriptor
} from '../src/index'
import { computeMountedSkillsDigest, FallbackSystemPromptTracker, planFallbackSystemPrompt } from '../src/stdio'

const demoSkills: readonly AttachedSkillDescriptor[] = [
  {
    id: 's1',
    name: 'Release Notes',
    folderName: 'release-notes',
    description: 'Draft release summaries',
    directory: '/skills/release-notes'
  }
]

describe('agent-runtime custom local profile contracts', () => {
  it('builds gateway and native skill prompt appendices and expands /skill: commands', () => {
    const gatewayAppendix = buildAttachedSkillPromptAppendix(demoSkills, { mode: 'mcp-gateway' })
    expect(gatewayAppendix).toContain('cherry_studio')
    expect(gatewayAppendix).toContain('skills__read_skill')
    expect(gatewayAppendix).toContain('release-notes')

    const nativeAppendix = buildAttachedSkillPromptAppendix(demoSkills, { mode: 'native' })
    expect(nativeAppendix).toContain('native skill entry')
    expect(nativeAppendix).not.toContain('skills__read_skill')

    expect(expandAttachedSkillPrompt('/skill:release-notes v2.0', demoSkills, { mode: 'mcp-gateway' })).toContain(
      'skills__read_skill'
    )
    expect(
      expandAttachedSkillPrompt('/skill:release-notes v2.0', demoSkills, {
        mode: 'native',
        resolveNativeSkillMdPath: (skill) => `${skill.directory}/SKILL.md`
      })
    ).toContain('/skills/release-notes/SKILL.md')
    expect(expandAttachedSkillPrompt('/skill:unknown', demoSkills)).toBeUndefined()
  })

  it('strictly matches and normalizes runtime MCP wire tool names', () => {
    expect(isRuntimeMcpWireTool('mcp__cherry_studio__automation__js', 'cherry_studio')).toBe(true)
    expect(isRuntimeMcpWireTool('mcp_cherry_studio_a1b2c3d4.automation__js', 'cherry_studio_a1b2c3d4')).toBe(true)
    expect(isRuntimeMcpWireTool('cherry_studio:automation__js', 'cherry_studio')).toBe(true)
    expect(isRuntimeMcpWireTool('cherry_studio:   ', 'cherry_studio')).toBe(false)
    expect(isRuntimeMcpWireTool('files_delete', 'cherry_studio')).toBe(false)
    expect(isRuntimeMcpWireTool('mcp__cherry_studio_other__automation__js', 'cherry_studio')).toBe(false)

    expect(normalizeRuntimeMcpToolName('mcp__cherry_studio_a1b2c3d4__automation__js', 'cherry_studio_a1b2c3d4')).toBe(
      'mcp__cherry_studio__automation__js'
    )
    expect(normalizeRuntimeMcpToolName('cherry_studio:redaction__redaction_status', 'cherry_studio')).toBe(
      'mcp__cherry_studio__redaction__redaction_status'
    )
    expect(
      normalizeRuntimeMcpToolName('mcp_cherry_studio_deadbeef.knowledge__kb_search', 'cherry_studio_deadbeef')
    ).toBe('mcp__cherry_studio__knowledge__kb_search')
    expect(normalizeRuntimeMcpToolName('other_tool', 'cherry_studio')).toBe('other_tool')
  })

  it('plans and tracks fallback <agent_instructions> across initial, updated, and cleared turns', () => {
    expect(extractSystemPromptText({ mode: 'append', text: '  Hello  ' })).toBe('Hello')
    expect(
      planFallbackSystemPrompt({ promptText: undefined, isResume: false, previousHash: undefined })
    ).toBeUndefined()

    const tracker = new FallbackSystemPromptTracker()
    const initial = tracker.plan({ systemPrompt: 'Rule A', isResume: false, previousHash: undefined })
    expect(initial?.block).toContain('<agent_instructions>\nRule A\n</agent_instructions>\n\n')
    expect(tracker.peekBlock()).toBe(initial?.block)
    const hashA = tracker.consumeCommitHash()
    expect(hashA).toBeTruthy()
    expect(tracker.peekBlock()).toBeUndefined()

    expect(tracker.plan({ systemPrompt: 'Rule A', isResume: true, previousHash: hashA })).toBeUndefined()
    const updated = tracker.plan({ systemPrompt: 'Rule B', isResume: true, previousHash: hashA })
    expect(updated?.block).toContain('supersedes-prior')
    expect(updated?.block).toContain('Rule B')

    const cleared = tracker.plan({ systemPrompt: undefined, isResume: true, previousHash: updated?.nextHash })
    expect(cleared?.block).toContain('cleared')
    expect(cleared?.nextHash).toBe('')
  })

  it('computes a deterministic mounted-skills digest', () => {
    const a = computeMountedSkillsDigest([
      { id: '1', name: 'A', folderName: 'alpha', description: '', directory: '/tmp/a' },
      { id: '2', name: 'B', folderName: 'beta', description: '', directory: '/tmp/b' }
    ])
    const b = computeMountedSkillsDigest([
      { id: '2', name: 'B', folderName: 'beta', description: '', directory: '/tmp/b' },
      { id: '1', name: 'A', folderName: 'alpha', description: '', directory: '/tmp/a' }
    ])
    expect(a).toBe(b)
    expect(a).toMatch(/^[a-f0-9]{16}$/)
  })
})
