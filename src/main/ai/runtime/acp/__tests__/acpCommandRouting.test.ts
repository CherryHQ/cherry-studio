import { describe, expect, it, vi } from 'vitest'

import { bindAcpHarness, type RequestDecision } from '../acpPresets'

function bindSession(presetId: string, initializeMetadata?: Record<string, unknown>) {
  const decide: RequestDecision = vi.fn()
  const protocol = bindAcpHarness(presetId, decide, { args: [], env: {} })
  expect(protocol?.bind).toBeDefined()
  return protocol!.bind!({
    agent: { request: vi.fn() },
    agentCapabilities: undefined,
    initializeMetadata,
    sessionId: 'session',
    currentModel: () => undefined
  })
}

describe('acpCommandRouting', () => {
  it('routes Grok Build Skills, workflows, and plugin commands distinctly from controls', () => {
    const session = bindSession('grok-build')

    expect(
      session.describeCommand!({
        name: 'review',
        description: 'Legacy Skill',
        _meta: { bareName: 'review', qualifiedName: 'user:review', path: '/fixture/SKILL.md' }
      })
    ).toEqual({ skill: true })
    expect(
      session.describeCommand!({
        name: 'code-review',
        description: 'Bundled Skill',
        _meta: { scope: 'bundled', path: '/Users/test/.grok/bundled/skills/code-review/SKILL.md' }
      })
    ).toEqual({ skill: true })
    expect(
      session.describeCommand!({
        name: 'feature-dev',
        description: 'Plugin command',
        _meta: {
          scope: 'plugin',
          path: '/Users/test/.claude/plugins/commands/feature-dev.md',
          pluginName: 'feature-dev'
        }
      })
    ).toEqual({ submitAsMessage: true })
    expect(
      session.describeCommand!({
        name: 'deep-research',
        description: 'Built-in workflow',
        _meta: { workflowSource: 'builtin', workflowPath: null }
      })
    ).toEqual({ submitAsMessage: true })
    expect(
      session.describeCommand!({
        name: 'ship',
        description: 'Project workflow',
        _meta: { bareName: 'ship', qualifiedName: 'project:ship', path: '/fixture/ship.md', workflowSource: 'project' }
      })
    ).toEqual({ submitAsMessage: true })
    expect(session.describeCommand!({ name: 'compact', description: 'Compact' })).toBeUndefined()
  })

  it('classifies Qwen Skills, built-in prompt commands, custom prompts, and /compress', () => {
    const session = bindSession('qwen')

    expect(
      session.describeCommand!({
        name: 'review',
        description: 'Skill',
        _meta: { source: 'skill-dir-command', altNames: ['review-now'] }
      })
    ).toEqual({ skill: true, aliases: ['review-now'] })
    expect(
      session.describeCommand!({
        name: 'bundled',
        description: 'Bundled skill',
        _meta: { source: 'bundled-skill' }
      })
    ).toEqual({ skill: true })

    for (const name of ['btw', 'init', 'insight', 'learn', 'summary']) {
      expect(session.describeCommand!({ name, description: name, _meta: { source: 'builtin-command' } })).toEqual({
        submitAsMessage: true
      })
    }
    expect(
      session.describeCommand!({ name: 'custom-check', description: 'Custom', _meta: { source: 'file-command' } })
    ).toEqual({ submitAsMessage: true })
    expect(
      session.describeCommand!({ name: 'compress', description: 'Compress', _meta: { source: 'builtin-command' } })
    ).toEqual({ argsAsMessage: true })
    for (const control of ['clear', 'status']) {
      expect(
        session.describeCommand!({ name: control, description: control, _meta: { source: 'builtin-command' } })
      ).toEqual({})
    }
  })

  it('marks Amp built-in prompt commands as user messages', () => {
    const session = bindSession('amp-acp')

    for (const name of ['init', 'refactor-commits', 'review', 'ship', 'update-base']) {
      expect(session.describeCommand!({ name, description: name })).toEqual({ submitAsMessage: true })
    }
  })

  it('routes OpenCode and Kilo built-in prompt commands and /compact regardless of steering support', () => {
    for (const session of [bindSession('opencode'), bindSession('opencode', { steering: { supported: true } })]) {
      for (const name of ['automation', 'init', 'review']) {
        expect(session.describeCommand!({ name, description: name })).toEqual({ submitAsMessage: true })
      }
      expect(session.describeCommand!({ name: 'compact', description: 'Compact' })).toEqual({ argsAsMessage: true })
    }

    const kilo = bindSession('kilo')
    for (const name of ['handoff', 'init', 'review']) {
      expect(kilo.describeCommand!({ name, description: name })).toEqual({ submitAsMessage: true })
    }
    expect(kilo.describeCommand!({ name: 'compact', description: 'Compact' })).toEqual({ argsAsMessage: true })
  })

  it('keeps Kimi controls distinct from bundled prompt commands and skills', () => {
    const session = bindSession('kimi')

    expect(session.describeCommand!({ name: 'skill:review', description: 'Skill' })).toEqual({ skill: true })
    expect(session.describeCommand!({ name: 'compact', description: 'Compact' })).toEqual({ argsAsMessage: true })
    for (const control of ['clear', 'help', 'mcp', 'new', 'plan', 'status', 'tasks', 'usage']) {
      expect(session.describeCommand!({ name: control, description: control })).toBeUndefined()
    }
    for (const prompt of ['check-kimi-code-docs', 'write-goal']) {
      expect(session.describeCommand!({ name: prompt, description: prompt })).toEqual({ submitAsMessage: true })
    }
  })

  it('routes CodeBuddy Skills, prompt commands, and /compact without misclassifying controls', () => {
    const session = bindSession('codebuddy-code')

    expect(
      session.describeCommand!({ name: 'review', description: 'Skill named review', _meta: { type: 'skill' } })
    ).toEqual({ skill: true })
    for (const compact of ['compact', '_compact']) {
      expect(session.describeCommand!({ name: compact, description: 'Compact' })).toEqual({ argsAsMessage: true })
    }
    for (const name of ['btw', 'code-review', 'commit-push-pr', 'deep-research', 'init', 'review', 'security-review']) {
      expect(session.describeCommand!({ name, description: name })).toEqual({ submitAsMessage: true })
    }
    for (const control of ['clear', 'context']) {
      expect(session.describeCommand!({ name: control, description: control })).toBeUndefined()
    }
  })

  it('routes Copilot, OMP, Devin, ZCode, Command Code, AtomCode, Maki, Vibe, and MiniMax built-in commands', () => {
    const copilot = bindSession('copilot')
    for (const name of ['blame', 'init', 'research', 'review', 'rubber-duck', 'security-review']) {
      expect(copilot.describeCommand!({ name, description: name })).toEqual({ submitAsMessage: true })
    }
    for (const name of ['compact', 'fleet']) {
      expect(copilot.describeCommand!({ name, description: name })).toEqual({ argsAsMessage: true })
    }
    for (const control of ['context', 'usage']) {
      expect(copilot.describeCommand!({ name: control, description: control })).toBeUndefined()
    }

    const omp = bindSession('omp')
    expect(omp.describeCommand!({ name: 'skill:review', description: 'Skill' })).toEqual({ skill: true })
    expect(omp.describeCommand!({ name: 'compact', description: 'Compact' })).toEqual({ argsAsMessage: true })
    for (const name of ['annotate', 'commit', 'force', 'green', 'init', 'ratchet', 'review']) {
      expect(omp.describeCommand!({ name, description: name })).toEqual({ submitAsMessage: true })
    }
    for (const control of ['model', 'usage']) {
      expect(omp.describeCommand!({ name: control, description: control })).toBeUndefined()
    }

    const devin = bindSession('devin')
    expect(
      devin.describeCommand!({ name: 'review', description: 'Skill', _meta: { 'cognition.ai/category': 'Skills' } })
    ).toEqual({ skill: true })
    for (const mode of ['ask', 'code', 'smart', 'bypass', 'fast']) {
      expect(devin.describeCommand!({ name: mode, description: mode })).toEqual({ argsAsMessage: true })
    }
    expect(devin.describeCommand!({ name: 'recap', description: 'Recap' })).toEqual({ submitAsMessage: true })
    for (const control of ['status', 'compact']) {
      expect(devin.describeCommand!({ name: control, description: control })).toBeUndefined()
    }

    const zcode = bindSession('zcode')
    expect(zcode.describeCommand!({ name: '$review', description: 'Skill' })).toEqual({
      skill: true,
      aliases: ['review']
    })
    expect(zcode.describeCommand!({ name: 'init', description: 'Init' })).toEqual({ submitAsMessage: true })
    expect(zcode.describeCommand!({ name: 'compact', description: 'Compact' })).toEqual({ argsAsMessage: true })
    for (const control of ['fork', 'mode']) {
      expect(zcode.describeCommand!({ name: control, description: control })).toBeUndefined()
    }

    const commandCode = bindSession('command-code')
    expect(commandCode.describeCommand!({ name: 'skill:review', description: 'Skill' })).toEqual({ skill: true })
    expect(commandCode.describeCommand!({ name: 'compact', description: 'Compact' })).toEqual({ argsAsMessage: true })
    expect(
      commandCode.describeCommand!({ name: 'herdr', description: 'Herdr', input: { hint: 'arguments' } })
    ).toBeUndefined()
    for (const name of ['loop', 'peek', 'skill-builder']) {
      expect(commandCode.describeCommand!({ name, description: name, input: { hint: 'arguments' } })).toEqual({
        submitAsMessage: true
      })
    }

    const atomcode = bindSession('atomcode')
    expect(atomcode.describeCommand!({ name: 'compact', description: 'Compact' })).toEqual({ argsAsMessage: true })
    for (const name of ['init', 'review', 'worklog']) {
      expect(atomcode.describeCommand!({ name, description: name })).toEqual({ submitAsMessage: true })
    }
    expect(
      atomcode.describeCommand!({ name: 'fix-github-issue', description: 'Fix', input: { hint: '[命令参数]' } })
    ).toEqual({ submitAsMessage: true })
    expect(
      atomcode.describeCommand!({ name: 'grill-me', description: 'Grill', input: { hint: '[给它的话]' } })
    ).toEqual({ submitAsMessage: true })
    for (const control of ['status', 'plan']) {
      expect(atomcode.describeCommand!({ name: control, description: control })).toBeUndefined()
    }

    const maki = bindSession('maki')
    expect(maki.describeCommand!({ name: 'compact', description: 'Compact' })).toEqual({ argsAsMessage: true })
    for (const name of ['project:review', 'user:review']) {
      expect(maki.describeCommand!({ name, description: name })).toEqual({ submitAsMessage: true })
    }

    const vibe = bindSession('mistral-vibe')
    expect(
      vibe.describeCommand!({ name: 'review', description: 'Skill', input: { hint: 'instructions for the skill' } })
    ).toEqual({ skill: true })
    for (const cmd of ['compact', 'retry']) {
      expect(vibe.describeCommand!({ name: cmd, description: cmd })).toEqual({ argsAsMessage: true })
    }
    expect(vibe.describeCommand!({ name: 'help', description: 'Help' })).toBeUndefined()

    const minimax = bindSession('minimax')
    expect(minimax.describeCommand!({ name: 'review', description: '[Skill] Review changes' })).toEqual({
      skill: true,
      description: 'Review changes'
    })
    expect(minimax.describeCommand!({ name: 'compact', description: 'Compact' })).toEqual({ argsAsMessage: true })
    expect(minimax.describeCommand!({ name: 'status', description: 'Status' })).toBeUndefined()
  })
})
