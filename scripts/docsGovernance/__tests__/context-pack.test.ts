import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { buildContextPack, estimateTokens, renderContextPack, renderContextPackJson } from '../context-pack'

const tempDirs: string[] = []

function makeFixtureRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-context-pack-'))
  tempDirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
  return dir
}

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('context-pack (pnpm context)', () => {
  it('resolves 1-hop imports via @typescript/native/sync, extracts domain INV-* and @quirk blocks within 1,500 tokens', () => {
    const root = makeFixtureRepo({
      'tsconfig.node.json': JSON.stringify({
        compilerOptions: {
          paths: { '@shared/*': ['./src/shared/*'] }
        }
      }),
      'docs/dev/sources-index.json': JSON.stringify({
        version: 1,
        documents: [
          { path: 'docs/dev/references/ai/README.md', sources: ['src/main/ai'] },
          { path: 'docs/dev/references/shared/README.md', sources: ['src/shared/utils'] }
        ]
      }),
      'docs/dev/references/ai/README.md': `---
description: AI domain
sources:
  - src/main/ai
---

# AI Domain

## Ownership & ACL
- Main owns stream persistence.

## Invariants
- \`INV-AI-01\` — At most one active stream per topic. (Enforced by: \`src/main/ai/a.test.ts\`)

## Deprecated & Anti-patterns
- Do not write tool approval states in renderer.
`,
      'docs/dev/glossary.md': `---
description: Glossary
---

# Glossary

| Term | Definition |
| --- | --- |
| Stream | Active model output pipeline keyed by topicId. |
`,
      'docs/dev/guidelines/sqlite.md': `---
description: SQLite write rules
---

# SQLite Guidelines
`,
      'src/shared/utils/guard.ts': `/**
 * @quirk chromium-stream-abort: AbortSignal may fire twice on window close
 * @why Renderer IPC disconnect races explicit cancel
 * @revisit Electron >= 48 unifies disconnect abort
 */
export const guardAbort = (): boolean => true
`,
      'src/main/ai/stream.ts': `import { guardAbort } from '@shared/utils/guard'

/**
 * @quirk provider-empty-delta: Some relays emit empty trailing chunks
 * @why OpenAI-compatible proxies flush keep-alive SSE frames
 * @revisit Upstream ai-sdk normalizes empty deltas
 */
export function openStream(): boolean {
  return guardAbort()
}
`
    })

    const pack = buildContextPack({ paths: ['src/main/ai/stream.ts'], maxTokens: 1500 }, root)
    expect(pack.oneHopImports).toEqual(['src/shared/utils/guard.ts'])
    expect(pack.domains).toEqual(['ai', 'shared'])
    expect(pack.domainContracts[0]?.invariants).toContain(
      '`INV-AI-01` — At most one active stream per topic. (Enforced by: `src/main/ai/a.test.ts`)'
    )
    expect(pack.targetQuirks).toHaveLength(1)
    expect(pack.importedQuirks).toHaveLength(1)
    expect(pack.glossary).toEqual([{ term: 'Stream', definition: 'Active model output pipeline keyed by topicId.' }])
    expect(pack.guidelines).toHaveLength(1)

    const rendered = renderContextPack(pack)
    expect(rendered.tokens).toBeLessThanOrEqual(1500)
    expect(rendered.markdown).toContain('INV-AI-01')
    expect(rendered.markdown).toContain('provider-empty-delta')
    expect(rendered.markdown).toContain('chromium-stream-abort')
  })

  it('enforces strict token budget truncation prioritizing INV-* and target quirks over lower-priority items (INV-CTX-10)', () => {
    const manyDocs = Array.from({ length: 40 }, (_, i) => ({
      path: `docs/dev/references/ai/sub-doc-${String(i).padStart(2, '0')}.md`,
      sources: ['src/main/ai']
    }))
    const root = makeFixtureRepo({
      'docs/dev/sources-index.json': JSON.stringify({
        version: 1,
        documents: [{ path: 'docs/dev/references/ai/README.md', sources: ['src/main/ai'] }, ...manyDocs]
      }),
      'docs/dev/references/ai/README.md': `---
description: AI domain
sources:
  - src/main/ai
---

# AI

## Invariants
- \`INV-AI-01\` — Critical invariant that must survive truncation.
`,
      'src/main/ai/entry.ts': `/**
 * @quirk hot-quirk: Must survive truncation
 * @why Upstream quirk
 * @revisit Never
 */
export const x = 1
`
    })

    const pack = buildContextPack({ paths: ['src/main/ai/entry.ts'], maxTokens: 200 }, root)
    const rendered = renderContextPack(pack)
    expect(rendered.tokens).toBeLessThanOrEqual(200)
    expect(rendered.markdown).toContain('INV-AI-01')
    expect(rendered.markdown).toContain('hot-quirk')
    expect(rendered.omitted.length).toBeGreaterThan(0)
  })

  it('ranks the most specific README-owning domain first and preserves target @quirk over secondary domains', () => {
    const root = makeFixtureRepo({
      'docs/dev/sources-index.json': JSON.stringify({
        version: 1,
        documents: [
          { path: 'docs/dev/references/ai/README.md', sources: ['src/main/ai'] },
          { path: 'docs/dev/references/ai/remote-agent.md', sources: ['src/main/features/apiGateway'] },
          { path: 'docs/dev/references/api-gateway/README.md', sources: ['src/main/features/apiGateway'] },
          { path: 'docs/dev/references/architecture/README.md', sources: ['src/main'] }
        ]
      }),
      'docs/dev/references/ai/README.md': `---
description: AI domain
sources:
  - src/main/ai
---

# AI

## Invariants
- \`INV-AI-01\` — ${'Long secondary invariant text '.repeat(35)}
`,
      'docs/dev/references/api-gateway/README.md': `---
description: API Gateway domain
sources:
  - src/main/features/apiGateway
---

# API Gateway

## Invariants
- \`INV-API-GATEWAY-01\` — Primary gateway invariant.
`,
      'docs/dev/references/architecture/README.md': `---
description: Architecture domain
sources:
  - src/main
---

# Architecture

## Invariants
- \`INV-ARCH-01\` — Broad parent invariant.
`,
      'src/main/features/apiGateway/ApiGatewayService.ts': `/**
 * @quirk gateway-eacces-bind: Retry on EACCES
 * @why Windows port reservation throws EACCES
 * @revisit Node normalizes reserved ports
 */
export const start = (): void => {}
`
    })

    const pack = buildContextPack(
      { paths: ['src/main/features/apiGateway/ApiGatewayService.ts'], maxTokens: 280 },
      root
    )
    expect(pack.domains[0]).toBe('api-gateway')
    const rendered = renderContextPack(pack)
    expect(rendered.markdown).toContain('INV-API-GATEWAY-01')
    expect(rendered.markdown).toContain('gateway-eacces-bind')
    expect(rendered.markdown.indexOf('INV-API-GATEWAY-01')).toBeLessThan(
      rendered.markdown.indexOf('gateway-eacces-bind')
    )
  })

  it('matches glossary terms on word tokens and primary domain without substring false positives', () => {
    const root = makeFixtureRepo({
      'docs/dev/sources-index.json': JSON.stringify({
        version: 1,
        documents: [
          { path: 'docs/dev/references/ai/README.md', sources: ['src/main/ai'] },
          { path: 'docs/dev/references/chat/README.md', sources: ['src/shared/utils/errorCategory.ts'] }
        ]
      }),
      'docs/dev/references/ai/README.md': `---
description: AI domain
sources:
  - src/main/ai
---

# AI
`,
      'docs/dev/references/chat/README.md': `---
description: Chat domain
sources:
  - src/shared/utils/errorCategory.ts
---

# Chat
`,
      'docs/dev/glossary.md': `---
description: Glossary
---

# Glossary

| Term | Definition | Owning reference |
| --- | --- | --- |
| \`Domain Invariant (INV-*)\` | Globally unique contract. | [Docs Index](./README.md) |
| \`Shared Cache\` | Main-authoritative ephemeral runtime state. | [Data Systems](./references/data/README.md) |
| \`Context\` | Structured state supplied to an LLM. | [AI Reference](./references/ai/README.md) |
`,
      'src/shared/utils/errorCategory.ts': `export const classifyContextOverflow = (): boolean => true\n`
    })

    const pack = buildContextPack({ paths: ['src/shared/utils/errorCategory.ts'] }, root)
    const terms = pack.glossary.map((g) => g.term)
    expect(terms).not.toContain('Domain Invariant (INV-*)')
    expect(terms).not.toContain('Shared Cache')

    const aiPack = buildContextPack({ domain: 'ai' }, root)
    const aiTerms = aiPack.glossary.map((g) => g.term)
    expect(aiTerms).not.toContain('Domain Invariant (INV-*)')
    expect(aiTerms).toContain('Context')
  })

  it('enforces --max-tokens strictly on both Markdown (including long headers) and --json output', () => {
    const manyTargets = Array.from({ length: 20 }, (_, i) => `src/main/ai/very-long-module-name-${i}.ts`)
    const files: Record<string, string> = {
      'docs/dev/sources-index.json': JSON.stringify({
        version: 1,
        documents: [{ path: 'docs/dev/references/ai/README.md', sources: ['src/main/ai'] }]
      }),
      'docs/dev/references/ai/README.md': `---
description: AI domain
sources:
  - src/main/ai
---

# AI

## Invariants
- \`INV-AI-01\` — Critical invariant that must be budgeted in both Markdown and JSON outputs.
`
    }
    for (const rel of manyTargets) {
      files[rel] =
        `/**\n * @quirk q-${rel}: Long quirk text for budgeting\n * @why Reason\n * @revisit Never\n */\nexport const v = 1\n`
    }
    const root = makeFixtureRepo(files)
    const pack = buildContextPack({ paths: manyTargets, maxTokens: 100 }, root)

    const md = renderContextPack(pack)
    expect(md.tokens).toBeLessThanOrEqual(100)
    expect(estimateTokens(md.markdown)).toBeLessThanOrEqual(100)

    const json = renderContextPackJson(pack)
    expect(json.tokens).toBeLessThanOrEqual(100)
    expect(estimateTokens(json.json)).toBeLessThanOrEqual(100)
    const parsed = JSON.parse(json.json) as { estimatedTokens: number; maxTokens: number }
    expect(parsed.maxTokens).toBe(100)
    expect(parsed.estimatedTokens).toBeLessThanOrEqual(100)
  })

  it('resolves conflicting @logger aliases per owning tsconfig (main vs renderer)', () => {
    const root = makeFixtureRepo({
      'tsconfig.node.json': JSON.stringify({
        compilerOptions: {
          paths: { '@logger': ['./src/main/core/logger/LoggerService'] }
        }
      }),
      'tsconfig.web.json': JSON.stringify({
        compilerOptions: {
          paths: { '@logger': ['./src/renderer/services/LoggerService'] }
        }
      }),
      'src/main/core/logger/LoggerService.ts': 'export const mainLogger = true\n',
      'src/renderer/services/LoggerService.ts': 'export const rendererLogger = true\n',
      'src/main/ai/worker.ts': "import { mainLogger } from '@logger'\nexport const a = mainLogger\n",
      'src/renderer/pages/App.tsx': "import { rendererLogger } from '@logger'\nexport const b = rendererLogger\n"
    })

    const mainPack = buildContextPack({ paths: ['src/main/ai/worker.ts'] }, root)
    expect(mainPack.oneHopImports).toEqual(['src/main/core/logger/LoggerService.ts'])

    const rendererPack = buildContextPack({ paths: ['src/renderer/pages/App.tsx'] }, root)
    expect(rendererPack.oneHopImports).toEqual(['src/renderer/services/LoggerService.ts'])
  })

  it('surfaces malformed @quirk blocks in warnings instead of dropping them silently', () => {
    const root = makeFixtureRepo({
      'src/main/ai/badQuirk.ts': `/**
 * @quirk missing-why-and-revisit
 */
export const bad = 1
`
    })

    const pack = buildContextPack({ paths: ['src/main/ai/badQuirk.ts'] }, root)
    expect(pack.targetQuirks).toEqual([])
    expect(pack.warnings.some((w) => w.includes('malformed @quirk') && w.includes('badQuirk.ts:1'))).toBe(true)
  })
})
