import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  checkWordBudget,
  CherryDocsCode,
  countMarkdownProseWords,
  DEFAULT_BUDGETS,
  DiagnosticDirectivePolicy,
  DocsMapperServer,
  parseDocBudgets,
  SpanMapKind,
  transformMarkdown
} from '../src/index'

const REPO = '/virtual/repo'

describe('transformMarkdown', () => {
  it('reports broken frontmatter sources via non-short-circuiting MissingPath directive (INV-CTX-02)', () => {
    const md = `---
description: Sample doc
sources:
  - src/main/existing.ts
  - src/main/missing.ts
---

# Sample
`
    const result = transformMarkdown({
      repoRoot: REPO,
      fileName: path.join(REPO, 'docs/dev/references/ai/sample.md'),
      content: md,
      fileExists: (p) => p.endsWith('src/main/existing.ts'),
      isDirectory: () => false
    })

    expect(result.diagnostics).toBeUndefined()
    expect(result.text).toContain('declare const __src_path_0: "src/main/existing.ts"')
    expect(
      result.supplemental?.some(
        (s) =>
          s.diagnosticDirectives?.unusedExpectDirectiveDiagnostics[0]?.code === CherryDocsCode.MissingPath &&
          s.diagnosticDirectives.unusedExpectDirectiveDiagnostics[0].messageText.includes('src/main/missing.ts')
      )
    ).toBe(true)
  })

  it('governs docs/dev/glossary.zh.md and reports broken relative links via MissingPath directive', () => {
    const md = `---
description: 词汇表
---

# 领域词汇表

[English](glossary.md) | 中文

[断链](./references/missing/README.md)
`
    const result = transformMarkdown({
      repoRoot: REPO,
      fileName: path.join(REPO, 'docs/dev/glossary.zh.md'),
      content: md,
      fileExists: (p) => p.endsWith('docs/dev/glossary.md'),
      isDirectory: () => false
    })

    expect(result.text).toContain('import type {} from "./glossary.md"')
    expect(
      result.supplemental?.some(
        (s) =>
          s.diagnosticDirectives?.unusedExpectDirectiveDiagnostics[0]?.code === CherryDocsCode.MissingPath &&
          s.diagnosticDirectives.unusedExpectDirectiveDiagnostics[0].messageText.includes(
            './references/missing/README.md'
          )
      )
    ).toBe(true)
  })

  it('projects @ref path#Symbol with Verbatim symbol mapping and Atom path mapping', () => {
    const md = '# Title\n\nSee `@ref src/main/ai/AiService.ts#AiService.streamText` for details.\n'
    const result = transformMarkdown({
      repoRoot: REPO,
      fileName: path.join(REPO, 'docs/dev/references/ai/sample.md'),
      content: md,
      fileExists: () => true,
      isDirectory: () => false
    })

    expect(result.text).toContain('import type { AiService as __sym_0 } from "../../../../src/main/ai/AiService.ts"')
    expect(result.text).toContain('type __mem_0 = __sym_0["streamText"]')
    const verbatimSeg = result.mappings?.find((seg) => seg[4] === SpanMapKind.Verbatim)
    expect(verbatimSeg).toBeDefined()
    if (verbatimSeg) {
      expect(result.text.slice(verbatimSeg[0], verbatimSeg[0] + verbatimSeg[1])).toBe('AiService')
      expect(md.slice(verbatimSeg[2], verbatimSeg[2] + verbatimSeg[3])).toBe('AiService')
    }
  })

  it('reports malformed @ref syntax via non-short-circuiting supplemental directive (code 9002)', () => {
    const md = '# Title\n\nBroken `@ref src/main/ai/AiService.ts` missing symbol.\n'
    const result = transformMarkdown({
      repoRoot: REPO,
      fileName: path.join(REPO, 'docs/dev/references/ai/sample.md'),
      content: md,
      fileExists: () => true,
      isDirectory: () => false
    })

    expect(result.diagnostics).toBeUndefined()
    expect(result.supplemental?.[0]?.diagnosticDirectives?.unusedExpectDirectiveDiagnostics[0]?.code).toBe(
      CherryDocsCode.MalformedRef
    )
  })

  it('registers domain INV-* entries in CherryInvariantRegistry with Atom span over quoted key', () => {
    const md = `# AI

## Invariants

- \`INV-AI-01\` — One active stream per topic. (Enforced by: \`src/main/ai/test.ts#streamTest\`)
`
    const result = transformMarkdown({
      repoRoot: REPO,
      fileName: path.join(REPO, 'docs/dev/references/ai/README.md'),
      content: md,
      fileExists: () => true,
      isDirectory: () => false
    })

    expect(result.text).toContain('interface CherryInvariantRegistry')
    expect(result.text).toContain('"INV-AI-01": "docs/dev/references/ai/README.md"')
    expect(result.text).toContain('import type { streamTest as __sym_0 } from "../../../../src/main/ai/test.ts"')

    const atomForInv = result.mappings?.find(
      (seg) => seg[4] === SpanMapKind.Atom && result.text.slice(seg[0], seg[0] + seg[1]) === '"INV-AI-01"'
    )
    expect(atomForInv).toBeDefined()
    if (atomForInv) {
      expect(md.slice(atomForInv[2], atomForInv[2] + atomForInv[3])).toBe('INV-AI-01')
    }

    // Chinese counterpart skips re-declaring the global interface key to avoid self-collision
    const zhResult = transformMarkdown({
      repoRoot: REPO,
      fileName: path.join(REPO, 'docs/dev/references/ai/README.zh.md'),
      content: md,
      fileExists: () => true,
      isDirectory: () => false
    })
    expect(zhResult.text).not.toContain('interface CherryInvariantRegistry')
    expect(zhResult.text).toContain('import type { streamTest as __sym_0 }')
  })

  it('emits isolated supplemental blocks for ts type-equiv, ts check, and ts bad with DiagnosticDirectives', () => {
    const md = `# Guidelines

\`\`\`ts type-equiv from="src/shared/types.ts#UserConfig"
type Expected = { id: string }
\`\`\`

\`\`\`ts check
const ok: number = 42
void ok
\`\`\`

\`\`\`ts bad
const bad: number = 'oops'
void bad
\`\`\`
`
    const result = transformMarkdown({
      repoRoot: REPO,
      fileName: path.join(REPO, 'docs/dev/guidelines/types.md'),
      content: md,
      fileExists: () => true,
      isDirectory: () => false
    })

    expect(result.supplemental).toHaveLength(3)
    expect(result.supplemental?.[0]?.text).toContain('import type { UserConfig as __Actual }')
    expect(result.supplemental?.[0]?.text).toContain('__AssertExact<Expected, __Actual>')
    expect(result.supplemental?.[1]?.text).toContain('const ok: number = 42')
    expect(result.supplemental?.[2]?.diagnosticDirectives).toEqual({
      unusedExpectDirectiveDiagnostics: [expect.objectContaining({ code: CherryDocsCode.UnusedBadExample })],
      directives: [expect.arrayContaining([DiagnosticDirectivePolicy.Expect, 0])]
    })
  })

  it('enforces domain README word budget via supplemental directive without masking primary bindings', () => {
    const prose = Array.from({ length: 20 }, (_, i) => `word${i}`).join(' ')
    const md = `# Domain\n\n${prose}\n\nSee \`@ref src/existing.ts#Ghost\`.\n`
    const result = transformMarkdown({
      repoRoot: REPO,
      fileName: path.join(REPO, 'docs/dev/references/demo/README.md'),
      content: md,
      budgets: { version: 1, defaults: { domainReadmeMaxWords: 10 }, baselines: {} },
      fileExists: () => true,
      isDirectory: () => false
    })

    // Primary module STILL carries the broken @ref binding, and TransformResult.diagnostics stays empty!
    expect(result.diagnostics).toBeUndefined()
    expect(result.text).toContain('import type { Ghost as __sym_0 }')
    expect(
      result.supplemental?.some(
        (s) => s.diagnosticDirectives?.unusedExpectDirectiveDiagnostics[0]?.code === CherryDocsCode.WordBudgetExceeded
      )
    ).toBe(true)
  })
})

describe('doc-budgets and DocsMapperServer', () => {
  it('counts prose words excluding YAML frontmatter, code blocks, and HTML comments', () => {
    const md = `---
description: ignored frontmatter words here
sources:
  - src/a
---

# Title One

<!-- hidden comment words -->

\`\`\`ts
const ignoredCodeWords = 1 + 2 + 3
\`\`\`

Visible two words.
`
    expect(countMarkdownProseWords(md)).toBe(6) // #, Title, One, Visible, two, words.
  })

  it('validates doc-budgets schema and baseline ratchet limits', () => {
    expect(parseDocBudgets('{"version":2}').error).toContain('unsupported doc-budgets version')
    const valid = parseDocBudgets(
      JSON.stringify({
        version: 1,
        defaults: { domainReadmeMaxWords: 1500 },
        baselines: { 'docs/dev/references/big/README.md': 2000 }
      })
    )
    expect(valid.error).toBeUndefined()
    expect(
      checkWordBudget('docs/dev/references/big/README.md', '# Big\n\nShort.', valid.config ?? DEFAULT_BUDGETS)
    ).toMatchObject({ limit: 2000, baselined: true, exceeded: false })
  })

  it('handles initialize, openProject option validation, and closeProject lifecycle', () => {
    const server = new DocsMapperServer()
    expect(
      server.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { positionEncodings: ['utf-8', 'utf-16'] }
      }).result
    ).toEqual({ positionEncoding: 'utf-16', diagnosticSource: 'cherry-docs' })

    const openBad = server.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'openProject',
      params: {
        configFileName: '/tmp/tsconfig.docs.json',
        projectHandle: 'h1',
        options: { budgetsPath: 'does-not-exist.json' },
        compilerOptions: {}
      }
    }).result as { optionDiagnostics?: Array<{ code: number }> }
    expect(openBad.optionDiagnostics?.[0]?.code).toBe(CherryDocsCode.InvalidOptionsOrBudgets)

    expect(
      server.handleRequest({ jsonrpc: '2.0', id: 3, method: 'closeProject', params: { projectHandle: 'h1' } }).result
    ).toBeNull()
  })
})
