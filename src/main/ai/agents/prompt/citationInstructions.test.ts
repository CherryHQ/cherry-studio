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

describe('synthesis file-back guidance (issue #31382)', () => {
  const onlyKnowledge = citationSection.bind(null, (server: string, name: string) =>
    name === 'kb_search' ? `<${server}/${name}>` : undefined
  )

  it('rides the citation section when a knowledge tool is citable', () => {
    const prompt = onlyKnowledge(true)

    expect(prompt).toContain('Synthesis file-back')
    expect(prompt).toContain('kb_manage')
    expect(prompt).toContain('single source')
    expect(prompt).toContain('contradiction')
    expect(prompt).toContain('plain sentence')
  })

  it('stays out of web-only sessions', () => {
    const prompt = citationSection((server, name) => (name === 'web_search' ? `<${server}/${name}>` : undefined), false)

    expect(prompt).toContain('<web-search/web_search>')
    expect(prompt).not.toContain('Synthesis file-back')
  })
})
