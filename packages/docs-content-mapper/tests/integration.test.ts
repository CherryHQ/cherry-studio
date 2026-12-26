import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import { ensureMapperBuilt } from '../../../scripts/docsGovernance/check-docs-types.mjs'
import { nativeTypeScriptCli } from '../../../scripts/typescript-native.mjs'

const REPO_ROOT = path.resolve(__dirname, '../../..')
const MAPPER_PKG_DIR = path.resolve(__dirname, '..')
const tempDirs: string[] = []

function createFixtureProject(files: Record<string, string>, budgets?: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-docs-mapper-e2e-'))
  tempDirs.push(dir)

  // Symlink workspace mapper package into fixture node_modules
  const scopeDir = path.join(dir, 'node_modules', '@cherrystudio')
  fs.mkdirSync(scopeDir, { recursive: true })
  fs.symlinkSync(MAPPER_PKG_DIR, path.join(scopeDir, 'docs-content-mapper'), 'dir')

  const budgetsFile = budgets ?? { version: 1, defaults: { domainReadmeMaxWords: 1500 }, baselines: {} }
  fs.mkdirSync(path.join(dir, 'docs/dev'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docs/dev/doc-budgets.json'), JSON.stringify(budgetsFile, null, 2))

  fs.writeFileSync(
    path.join(dir, 'tsconfig.docs.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'esnext',
          module: 'esnext',
          moduleResolution: 'bundler',
          allowImportingTsExtensions: true,
          noEmit: true,
          strict: true,
          skipLibCheck: true
        },
        contentMappers: [
          {
            package: '@cherrystudio/docs-content-mapper',
            extensions: ['.md'],
            include: ['docs/dev/references/**/*.md', 'docs/dev/guidelines/**/*.md', 'docs/dev/glossary.md'],
            options: {
              budgetsPath: 'docs/dev/doc-budgets.json',
              invariantRegistryInterface: 'CherryInvariantRegistry'
            }
          }
        ],
        include: ['docs/dev/references/**/*.md', 'docs/dev/guidelines/**/*.md', 'docs/dev/glossary.md']
      },
      null,
      2
    )
  )

  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }

  return dir
}

function runTsc(projectDir: string): { status: number | null; output: string } {
  const result = spawnSync(
    process.execPath,
    [nativeTypeScriptCli, '--noEmit', '--runExternalCode', '-p', path.join(projectDir, 'tsconfig.docs.json')],
    {
      cwd: projectDir,
      encoding: 'utf8',
      timeout: 30000
    }
  )
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

beforeAll(() => {
  const status = ensureMapperBuilt('pipe')
  if (status !== 0) {
    throw new Error(`Failed to build @cherrystudio/docs-content-mapper before integration tests (exit ${status})`)
  }
}, 60000)

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('docs-content-mapper TS 7.1.2 end-to-end integration', () => {
  it('passes valid @ref, sources, INV-*, ts type-equiv, ts check, and ts bad fixtures (AC2-AC5)', () => {
    const dir = createFixtureProject({
      'src/domain/types.ts':
        'export interface SessionState { id: string; active: boolean }\nexport const run = (n: number): number => n + 1\n',
      'src/domain/session.test.ts': 'export const sessionInvariantTest = true\n',
      'docs/dev/references/session/README.md': `---
description: Session domain
sources:
  - src/domain/types.ts
---

# Session

See \`@ref src/domain/types.ts#SessionState\` and \`@ref src/domain/types.ts#run\`.

## Invariants

- \`INV-SESSION-01\` — Session IDs are strings. (Enforced by: \`src/domain/session.test.ts#sessionInvariantTest\`)

\`\`\`ts type-equiv from="src/domain/types.ts#SessionState"
type DocumentedSession = {
  id: string
  active: boolean
}
\`\`\`

\`\`\`ts check
import type { SessionState } from '../../../../src/domain/types.ts'
const s: SessionState = { id: 'a', active: true }
void s
\`\`\`
`,
      'docs/dev/guidelines/session.md': `---
description: Session guidelines
---

# Session Guidelines

\`\`\`ts bad
import type { SessionState } from '../../../src/domain/types.ts'
const broken: SessionState = { id: 123, active: true }
void broken
\`\`\`
`
    })

    const res = runTsc(dir)
    expect(res.status, res.output).toBe(0)
  })

  it('catches broken sources, missing @ref symbol, and broken relative link with real TS errors (AC2)', () => {
    const dir = createFixtureProject({
      'src/domain/types.ts': 'export interface SessionState { id: string }\n',
      'docs/dev/references/session/README.md': `---
description: Session domain
sources:
  - src/domain/deleted.ts
---

# Session

Broken ref: \`@ref src/domain/types.ts#RenamedSymbol\`.
Broken link: [missing](./does-not-exist.md).
`
    })

    const res = runTsc(dir)
    expect(res.status).not.toBe(0)
    expect(res.output).toContain('cherry-docs9007')
    expect(res.output).toContain('TS2305')
    expect(res.output).toContain('deleted.ts')
    expect(res.output).toContain('RenamedSymbol')
    expect(res.output).toContain('does-not-exist.md')
  })

  it('rejects same-stem wrong-extension typos in sources, links, @ref, and INV-* Enforced by without bundler fallback', () => {
    const dir = createFixtureProject({
      'src/domain/types.ts': 'export interface SessionState { id: string }\n',
      'docs/dev/references/session/README.md': `---
description: Session domain
sources:
  - src/domain/types.js
---

# Session

Wrong-ext ref: \`@ref src/domain/types.js#SessionState\`.
Wrong-ext link: [types](../../../../src/domain/types.js).

## Invariants

- \`INV-SESSION-02\` — Enforced path must match exact filename. (Enforced by: \`src/domain/types.js#SessionState\`)
`
    })

    const res = runTsc(dir)
    expect(res.status).not.toBe(0)
    const missingMatches = res.output.match(/cherry-docs9007/gu) ?? []
    expect(missingMatches.length, res.output).toBeGreaterThanOrEqual(4)
    expect(res.output).toContain('src/domain/types.js')
  })

  it('compiles multiline ts check, ts bad, and ts type-equiv fences nested inside blockquotes and indented lists', () => {
    const dir = createFixtureProject({
      'src/domain/types.ts': 'export interface SessionState { id: string; active: boolean }\n',
      'docs/dev/guidelines/nested.md': `---
description: Nested fence checks
---

# Nested Fences

> Nested invalid check inside blockquote:
>
> \`\`\`ts check
> const brokenNested: number = 'not-a-number'
> void brokenNested
> \`\`\`

- Nested stale negative example inside list item:

  \`\`\`ts bad
  const validLine1: number = 1
  const validLine2: number = validLine1 + 2
  void validLine2
  \`\`\`

- Nested drifted type-equiv inside list item:

  \`\`\`ts type-equiv from="src/domain/types.ts#SessionState"
  type DriftedNested = {
    id: string
  }
  \`\`\`
`
    })

    const res = runTsc(dir)
    expect(res.status).not.toBe(0)
    // Invalid nested `ts check` produces TS2322 at the exact blockquote line/column
    expect(res.output).toContain('docs/dev/guidelines/nested.md(10,9): error TS2322')
    // Stale nested `ts bad` produces cherry-docs9001 at the exact indented list line/column
    expect(res.output).toContain('docs/dev/guidelines/nested.md(17,3): error cherry-docs9001')
    // Drifted nested `ts type-equiv` produces TS2322 on the fence header
    expect(res.output).toContain('docs/dev/guidelines/nested.md(24,3): error TS2322')
  })

  it('reports TS2717 mapped directly to conflicting Markdown lines on duplicate INV-* IDs (AC3)', () => {
    const dir = createFixtureProject({
      'src/a.test.ts': 'export const a = 1\n',
      'docs/dev/references/alpha/README.md': `---
description: Alpha
sources:
  - src/a.test.ts
---

# Alpha

## Invariants

- \`INV-SHARED-01\` — First owner. (Enforced by: \`src/a.test.ts\`)
`,
      'docs/dev/references/beta/README.md': `---
description: Beta
sources:
  - src/a.test.ts
---

# Beta

## Invariants

- \`INV-SHARED-01\` — Duplicate owner. (Enforced by: \`src/a.test.ts\`)
`
    })

    const res = runTsc(dir)
    expect(res.status).not.toBe(0)
    expect(res.output).toContain('TS2717')
    expect(res.output).toContain('docs/dev/references/beta/README.md(11,')
  })

  it('catches drifted ts type-equiv and stale ts bad anti-patterns via cherry-docs9001 (AC4)', () => {
    const dir = createFixtureProject({
      'src/domain/types.ts': 'export interface SessionState { id: string; active: boolean; extra: number }\n',
      'docs/dev/guidelines/drifted.md': `---
description: Drifted examples
---

# Drifted

\`\`\`ts type-equiv from="src/domain/types.ts#SessionState"
type DocumentedSession = {
  id: string
  active: boolean
}
\`\`\`

\`\`\`ts bad
const actuallyValid: number = 123
void actuallyValid
\`\`\`
`
    })

    const res = runTsc(dir)
    expect(res.status).not.toBe(0)
    expect(res.output).toContain('TS2322')
    expect(res.output).toContain('cherry-docs9001')
  })

  it('reports word-budget overflow (cherry-docs9005) WITHOUT short-circuiting broken @ref semantic checks (AC5 & INV-CTX-02)', () => {
    const bloatedProse = Array.from({ length: 25 }, (_, i) => `proseword${i}`).join(' ')
    const dir = createFixtureProject(
      {
        'src/domain/types.ts': 'export interface RealType { id: string }\n',
        'docs/dev/references/bloated/README.md': `---
description: Bloated domain
sources:
  - src/domain/types.ts
---

# Bloated

${bloatedProse}

Broken ref on same file: \`@ref src/domain/types.ts#MissingExport\`.
`
      },
      { version: 1, defaults: { domainReadmeMaxWords: 10 }, baselines: {} }
    )

    const res = runTsc(dir)
    expect(res.status).not.toBe(0)
    // BOTH the word budget error AND the semantic TS2305 error must be reported in the same compilation!
    expect(res.output).toContain('cherry-docs9005')
    expect(res.output).toContain('TS2305')
    expect(res.output).toContain('MissingExport')
  })

  it('achieves negative-fixture parity with legacy link and frontmatter-source checks (AC11)', () => {
    const dir = createFixtureProject({
      'src/existing.ts': 'export const ok = 1\n',
      'docs/dev/references/parity/README.md': `---
description: Negative parity fixture
sources:
  - src/existing.ts
  - src/deleted-source.ts
---

# Parity Fixture

- Broken relative doc link: [gone](./missing-child.md)
- Broken relative image link: ![diagram](./missing-diagram.png)
`
    })

    const res = runTsc(dir)
    expect(res.status).not.toBe(0)
    expect(res.output).toContain('deleted-source.ts')
    expect(res.output).toContain('missing-child.md')
    expect(res.output).toContain('missing-diagram.png')
  })

  it('keeps tsconfig.docs.json decoupled from root tsconfig.json references (INV-CTX-01)', () => {
    const rootTsconfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tsconfig.json'), 'utf8')) as {
      references?: Array<{ path: string }>
    }
    const refPaths = (rootTsconfig.references ?? []).map((r) => r.path)
    expect(refPaths.some((p) => p.includes('tsconfig.docs.json'))).toBe(false)
  })
})
