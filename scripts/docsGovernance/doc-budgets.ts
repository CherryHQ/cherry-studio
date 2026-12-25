/** Inspect or ratchet domain README word-count baselines in `docs/dev/doc-budgets.json`. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import {
  countMarkdownProseWords,
  DEFAULT_DOMAIN_README_MAX_WORDS,
  loadBudgets,
  type DocBudgetsConfig
} from '../../packages/docs-content-mapper/src/budgets'

const ROOT = path.resolve(__dirname, '../..')
const BUDGETS_REL = 'docs/dev/doc-budgets.json'

export function listDomainReadmes(repoRoot: string): string[] {
  const refsDir = path.join(repoRoot, 'docs/dev/references')
  if (!fs.existsSync(refsDir)) return []
  return fs
    .readdirSync(refsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `docs/dev/references/${entry.name}/README.md`)
    .filter((rel) => fs.existsSync(path.join(repoRoot, rel)))
    .sort()
}

export function computeRatchetedBudgets(repoRoot: string, current?: DocBudgetsConfig): DocBudgetsConfig {
  const maxWords = current?.defaults.domainReadmeMaxWords ?? DEFAULT_DOMAIN_README_MAX_WORDS
  const existingBaselines = current?.baselines ?? {}
  const baselines: Record<string, number> = {}
  const violations: string[] = []

  for (const rel of listDomainReadmes(repoRoot)) {
    const words = countMarkdownProseWords(fs.readFileSync(path.join(repoRoot, rel), 'utf8'))
    if (words > maxWords) {
      const prev = existingBaselines[rel]
      if (prev === undefined) {
        violations.push(`${rel}: ${words} words exceeds limit (${maxWords}); --ratchet cannot add new baselines`)
      } else if (words > prev) {
        violations.push(`${rel}: ${words} words exceeds existing baseline (${prev}); --ratchet only lowers baselines`)
      } else {
        baselines[rel] = Math.min(prev, words)
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(`Refusing to ratchet upward:\n${violations.map((v) => `  ${v}`).join('\n')}`)
  }

  return {
    version: 1,
    defaults: { domainReadmeMaxWords: maxWords },
    baselines
  }
}

export function checkBudgets(repoRoot: string): string[] {
  const loaded = loadBudgets(repoRoot, BUDGETS_REL)
  if (loaded.error) return [loaded.error]
  const errors: string[] = []
  const maxWords = loaded.config.defaults.domainReadmeMaxWords
  const seen = new Set<string>()

  for (const rel of listDomainReadmes(repoRoot)) {
    seen.add(rel)
    const words = countMarkdownProseWords(fs.readFileSync(path.join(repoRoot, rel), 'utf8'))
    const baseline = loaded.config.baselines[rel]
    const limit = baseline ?? maxWords
    if (words > limit) {
      errors.push(`${rel}: ${words} words exceeds ${baseline ? 'baseline ratchet' : 'limit'} (${limit})`)
    } else if (baseline !== undefined && words <= maxWords) {
      errors.push(
        `${rel}: ${words} words is now <= ${maxWords}; remove stale baseline via \`pnpm docs:budgets --ratchet\``
      )
    }
  }

  for (const rel of Object.keys(loaded.config.baselines)) {
    if (!seen.has(rel)) errors.push(`${rel}: stale baseline entry for missing domain README`)
  }
  return errors
}

const main = (): void => {
  const ratchet = process.argv.includes('--ratchet')
  const budgetsPath = path.join(ROOT, BUDGETS_REL)
  if (ratchet) {
    const existing = fs.existsSync(budgetsPath) ? loadBudgets(ROOT, BUDGETS_REL).config : undefined
    const next = computeRatchetedBudgets(ROOT, existing)
    fs.writeFileSync(budgetsPath, `${JSON.stringify(next, null, 2)}\n`)
    console.log(`Updated ${BUDGETS_REL} (${Object.keys(next.baselines).length} baselined domain READMEs).`)
    return
  }
  const errors = checkBudgets(ROOT)
  if (errors.length > 0) {
    console.error('Doc budget violations:')
    for (const error of errors) console.error(`  ${error}`)
    process.exitCode = 1
    return
  }
  console.log('Doc budgets OK.')
}

if (require.main === module) main()
