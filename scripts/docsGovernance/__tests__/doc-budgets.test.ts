import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { checkBudgets, computeRatchetedBudgets } from '../doc-budgets'

const tempDirs: string[] = []

function makeFixtureRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-doc-budgets-'))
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

describe('doc-budgets (--ratchet downward-only invariant)', () => {
  it('lowers existing baselines and removes entries once <= maxWords', () => {
    const root = makeFixtureRepo({
      'docs/dev/references/alpha/README.md': `# Alpha\n\n${Array.from({ length: 18 }, (_, i) => `word${i}`).join(' ')}\n`,
      'docs/dev/references/beta/README.md': '# Beta\n\nShort summary.\n'
    })

    const next = computeRatchetedBudgets(root, {
      version: 1,
      defaults: { domainReadmeMaxWords: 10 },
      baselines: {
        'docs/dev/references/alpha/README.md': 30,
        'docs/dev/references/beta/README.md': 25
      }
    })

    expect(next.baselines).toEqual({
      'docs/dev/references/alpha/README.md': 20
    })
  })

  it('refuses to add a new baseline when an unlisted domain README exceeds maxWords', () => {
    const root = makeFixtureRepo({
      'docs/dev/references/newdomain/README.md': `# New\n\n${Array.from({ length: 20 }, (_, i) => `word${i}`).join(' ')}\n`
    })

    expect(() =>
      computeRatchetedBudgets(root, {
        version: 1,
        defaults: { domainReadmeMaxWords: 10 },
        baselines: {}
      })
    ).toThrow(/--ratchet cannot add new baselines/u)
  })

  it('refuses to raise an existing baseline when a baselined README grows', () => {
    const root = makeFixtureRepo({
      'docs/dev/references/alpha/README.md': `# Alpha\n\n${Array.from({ length: 25 }, (_, i) => `word${i}`).join(' ')}\n`
    })

    expect(() =>
      computeRatchetedBudgets(root, {
        version: 1,
        defaults: { domainReadmeMaxWords: 10 },
        baselines: { 'docs/dev/references/alpha/README.md': 20 }
      })
    ).toThrow(/--ratchet only lowers baselines/u)
  })

  it('checkBudgets flags over-budget READMEs and stale baselines', () => {
    const root = makeFixtureRepo({
      'docs/dev/doc-budgets.json': JSON.stringify({
        version: 1,
        defaults: { domainReadmeMaxWords: 10 },
        baselines: {
          'docs/dev/references/short/README.md': 20,
          'docs/dev/references/gone/README.md': 20
        }
      }),
      'docs/dev/references/short/README.md': '# Short\n\nWithin limit.\n',
      'docs/dev/references/big/README.md': `# Big\n\n${Array.from({ length: 15 }, (_, i) => `w${i}`).join(' ')}\n`
    })

    const errors = checkBudgets(root)
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('docs/dev/references/big/README.md'),
        expect.stringContaining('remove stale baseline'),
        expect.stringContaining('docs/dev/references/gone/README.md')
      ])
    )
  })
})
