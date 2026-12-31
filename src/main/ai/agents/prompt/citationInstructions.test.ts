import { describe, expect, it } from 'vitest'

import { builtinMcpGuidance } from '@main/services/plugins/builtinAgentPlugins'

function citationSection(
  referenceTool: (server: string, tool: string) => string | undefined,
  includeKnowledgeCitations: boolean
) {
  return builtinMcpGuidance({ referenceTool, includeKnowledgeCitations }).find(([key]) => key === 'citations')?.[2]
}

const ref = (server: string, name: string) => `<${server}/${name}>`

describe('citationSection', () => {
  // A Pi Durable Agent reaches these tools as codemode globals; the Claude Code name matched nothing it calls.
  it('names the lookup tools in the runtime call form', () => {
    const prompt = citationSection(ref, true)

    expect(prompt).toContain('<web-search/web_search> / <web-search/web_fetch>')
    expect(prompt).toContain('<knowledge/kb_search> / <knowledge/kb_read>')
    expect(prompt).not.toContain('mcp__web-search__')
    expect(prompt).not.toContain('mcp__knowledge__')
  })

  it('names only the lookups the Agent can call, and nothing when it can call none', () => {
    const prompt = citationSection((server, tool) => (tool === 'web_search' ? ref(server, tool) : undefined), false)
    expect(prompt).toContain('<web-search/web_search>')
    expect(prompt).not.toContain('web_fetch')
    expect(citationSection(() => undefined, false)).toBeUndefined()
  })
})

describe('synthesis file-back guidance (issue #31408 review)', () => {
  const knowledge = (tools: readonly string[]) => (server: string, name: string) =>
    tools.includes(name) ? `<${server}/${name}>` : undefined

  // The save offer names a write tool — it must appear only when that tool is actually reachable,
  // and spelled in the runtime's call form (a bare `kb_manage` matches nothing a qualified-MCP
  // session can call, and no write form at all matches a read-only session).
  it('offers the save in the resolved kb_manage call form when the write tool is reachable', () => {
    const prompt = citationSection(knowledge(['kb_search', 'kb_manage']), true)

    expect(prompt).toContain('Synthesis')
    expect(prompt).toContain('<knowledge/kb_manage>')
  })

  // Read-only sessions keep the writing discipline (confidence, contradictions, plain sentences)
  // but must never be told to call a tool they do not have.
  it('keeps the text discipline and drops the save offer when kb_manage is unreachable', () => {
    const prompt = citationSection(knowledge(['kb_search']), true)

    expect(prompt).toContain('Synthesis')
    expect(prompt).toContain('single source')
    expect(prompt).toContain('contradiction')
    expect(prompt).toContain('plain sentence')
    expect(prompt).not.toContain('kb_manage')
  })

  it('stays out of web-only sessions', () => {
    const prompt = citationSection((server, name) => (name === 'web_search' ? `<${server}/${name}>` : undefined), false)

    expect(prompt).toContain('<web-search/web_search>')
    expect(prompt).not.toContain('Synthesis')
  })

  // Codemode sessions get bare tool names: the offer follows the citable set, not the citation list.
  it('uses bare names and follows the citable set in the codemode form', () => {
    const section = (tools: readonly string[]) =>
      builtinMcpGuidance({ citableTools: tools, includeKnowledgeCitations: true }).find(
        ([key]) => key === 'citations'
      )?.[2]

    expect(section(['kb_search', 'kb_read', 'kb_manage'])).toContain(' kb_manage ')
    const readOnly = section(['kb_search', 'kb_read'])
    expect(readOnly).toContain('single source')
    expect(readOnly).not.toContain('kb_manage')
  })
})
