/** Assemble a deterministic <= 1,500-token pre-edit context pack for a file path or domain. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { parseArgs } from 'node:util'

import { type Node, SyntaxKind } from '@typescript/native/ast'
import { isCallExpression, isExportDeclaration, isImportDeclaration, isStringLiteral } from '@typescript/native/ast/is'
import { API } from '@typescript/native/sync'
import matter from 'gray-matter'

import { findAffectedDocs } from './find-affected-docs.mjs'
import { scanQuirksFallback, scanQuirksInSource, type QuirkBlock } from './quirk-scanner'

const ROOT = path.resolve(__dirname, '../..')
export const DEFAULT_MAX_TOKENS = 1500
const MODULE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']

export interface DomainContractSummary {
  domain: string
  readmePath: string
  primary?: boolean
  ownership: string[]
  invariants: string[]
  tombstones: string[]
}

export interface GlossaryEntry {
  term: string
  definition: string
}

export interface GuidelinePointer {
  path: string
  title: string
  description: string
}

export interface ContextPack {
  targets: string[]
  domains: string[]
  oneHopImports: string[]
  domainContracts: DomainContractSummary[]
  targetQuirks: QuirkBlock[]
  importedQuirks: QuirkBlock[]
  glossary: GlossaryEntry[]
  guidelines: GuidelinePointer[]
  relatedDocs: string[]
  warnings: string[]
  omitted: string[]
  estimatedTokens: number
  maxTokens: number
}

const normalize = (value: string): string =>
  value
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/u, '')
    .replace(/\/$/u, '')

/** Deterministic offline token estimator: ceil(non-CJK chars / 4) + CJK chars. */
export function estimateTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1
    } else {
      other += 1
    }
  }
  return cjk + Math.ceil(other / 4)
}

interface AliasRule {
  prefix: string
  suffix: string
  targets: string[]
}

interface ProjectAliasTable {
  node: AliasRule[]
  web: AliasRule[]
  fallback: AliasRule[]
}

function readAliasesFromTsconfig(repoRoot: string, configName: string): AliasRule[] {
  const abs = path.join(repoRoot, configName)
  if (!fs.existsSync(abs)) return []
  try {
    const parsed = JSON.parse(fs.readFileSync(abs, 'utf8')) as {
      compilerOptions?: { paths?: Record<string, string[]> }
    }
    const pathsObj = parsed.compilerOptions?.paths ?? {}
    const rules: AliasRule[] = []
    for (const [pattern, targets] of Object.entries(pathsObj)) {
      const star = pattern.indexOf('*')
      if (star >= 0) {
        rules.push({
          prefix: pattern.slice(0, star),
          suffix: pattern.slice(star + 1),
          targets
        })
      } else {
        rules.push({ prefix: pattern, suffix: '', targets })
      }
    }
    return rules
  } catch {
    return []
  }
}

function loadProjectAliases(repoRoot: string): ProjectAliasTable {
  return {
    node: readAliasesFromTsconfig(repoRoot, 'tsconfig.node.json'),
    web: readAliasesFromTsconfig(repoRoot, 'tsconfig.web.json'),
    fallback: readAliasesFromTsconfig(repoRoot, 'tsconfig.json')
  }
}

function aliasesForFile(relFile: string, table: ProjectAliasTable): AliasRule[] {
  const normalized = normalize(relFile)
  const isRendererOrPreload = normalized.startsWith('src/renderer/') || normalized.startsWith('src/preload/')
  const primary = isRendererOrPreload ? table.web : table.node
  return primary.length > 0 ? [...primary, ...table.fallback] : [...table.node, ...table.web, ...table.fallback]
}

function resolveCandidateFile(absBase: string): string | null {
  if (fs.existsSync(absBase) && fs.statSync(absBase).isFile()) return absBase
  for (const ext of MODULE_EXTENSIONS) {
    const withExt = `${absBase}${ext}`
    if (fs.existsSync(withExt) && fs.statSync(withExt).isFile()) return withExt
  }
  if (fs.existsSync(absBase) && fs.statSync(absBase).isDirectory()) {
    for (const ext of MODULE_EXTENSIONS) {
      const idx = path.join(absBase, `index${ext}`)
      if (fs.existsSync(idx) && fs.statSync(idx).isFile()) return idx
    }
  }
  return null
}

function resolveImportSpecifier(
  repoRoot: string,
  fromAbsFile: string,
  specifier: string,
  aliases: AliasRule[]
): string | null {
  if (specifier.startsWith('.')) {
    const resolved = resolveCandidateFile(path.resolve(path.dirname(fromAbsFile), specifier))
    return resolved ? normalize(path.relative(repoRoot, resolved)) : null
  }
  for (const rule of aliases) {
    if (rule.suffix === '' && !rule.targets.some((t) => t.includes('*'))) {
      if (specifier === rule.prefix) {
        for (const t of rule.targets) {
          const resolved = resolveCandidateFile(path.resolve(repoRoot, t))
          if (resolved) return normalize(path.relative(repoRoot, resolved))
        }
      }
      continue
    }
    if (specifier.startsWith(rule.prefix) && specifier.endsWith(rule.suffix)) {
      const wildcard = specifier.slice(rule.prefix.length, specifier.length - rule.suffix.length)
      for (const t of rule.targets) {
        const mapped = t.replace('*', wildcard)
        const resolved = resolveCandidateFile(path.resolve(repoRoot, mapped))
        if (resolved) return normalize(path.relative(repoRoot, resolved))
      }
    }
  }
  return null
}

/** Extract 1-hop static import specifiers via `@typescript/native/sync` AST API. */
export function extractStaticImportSpecifiers(
  api: API,
  filePath: string,
  content: string
): { specifiers: string[]; degraded: boolean } {
  try {
    using parsed = api.createSourceFile(filePath, content)
    const source = parsed.sourceFile
    const specifiers = new Set<string>()
    for (const stmt of source.statements) {
      if (isImportDeclaration(stmt) && isStringLiteral(stmt.moduleSpecifier)) {
        specifiers.add(stmt.moduleSpecifier.text)
      } else if (isExportDeclaration(stmt) && stmt.moduleSpecifier && isStringLiteral(stmt.moduleSpecifier)) {
        specifiers.add(stmt.moduleSpecifier.text)
      }
    }
    const visit = (node: Node): void => {
      if (
        isCallExpression(node) &&
        node.expression.kind === SyntaxKind.ImportKeyword &&
        node.arguments[0] &&
        isStringLiteral(node.arguments[0])
      ) {
        specifiers.add(node.arguments[0].text)
      }
      node.forEachChild(visit)
    }
    visit(source)
    return { specifiers: [...specifiers].sort(), degraded: false }
  } catch {
    return { specifiers: [], degraded: true }
  }
}

function extractMarkdownSections(content: string): Map<string, string[]> {
  const { content: body } = matter(content)
  const lines = body.split(/\r?\n/u)
  const sections = new Map<string, string[]>()
  let currentHeading: string | null = null
  let inFence = false

  for (const line of lines) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const h2 = /^##\s+(.+?)\s*$/u.exec(line)
    if (h2?.[1]) {
      currentHeading = h2[1].trim().toLowerCase()
      if (!sections.has(currentHeading)) sections.set(currentHeading, [])
      continue
    }
    if (currentHeading !== null) {
      const trimmed = line.trim()
      if (trimmed) sections.get(currentHeading)!.push(trimmed)
    }
  }
  return sections
}

function parseDomainReadme(repoRoot: string, domain: string): DomainContractSummary | null {
  const readmeRel = `docs/dev/references/${domain}/README.md`
  const readmeAbs = path.join(repoRoot, readmeRel)
  if (!fs.existsSync(readmeAbs)) return null

  const sections = extractMarkdownSections(fs.readFileSync(readmeAbs, 'utf8'))
  const collectByKeys = (keys: string[], maxItems: number): string[] => {
    const out: string[] = []
    for (const key of keys) {
      const lines = sections.get(key)
      if (!lines) continue
      for (const line of lines) {
        if (line.startsWith('-') || line.startsWith('*') || /^\d+\./u.test(line)) {
          if (out.length >= maxItems) return out
          out.push(line.replace(/^[-*]\s+/u, ''))
        } else if (!line.startsWith('|') && !line.startsWith('#')) {
          if (out.length > 0) out[out.length - 1] = `${out[out.length - 1]} ${line}`
          else out.push(line)
        }
      }
    }
    return out
  }

  return {
    domain,
    readmePath: readmeRel,
    ownership: collectByKeys(['ownership & acl', 'ownership and boundaries', 'ownership'], 6),
    invariants: collectByKeys(['invariants', 'key invariants'], 12),
    tombstones: collectByKeys(['deprecated & anti-patterns', 'anti-patterns', 'tombstones', 'deprecated'], 8)
  }
}

const PATH_BOILERPLATE_TOKENS = new Set([
  'src',
  'main',
  'renderer',
  'shared',
  'preload',
  'packages',
  'scripts',
  'tests',
  'utils',
  'types',
  'services',
  'features',
  'core',
  'components',
  'hooks',
  'pages',
  'index',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'md'
])

const GLOSSARY_STOP_WORDS = new Set(['and', 'the', 'of', 'for', 'in', 'a', 'an', 'on', 'to', 'vs'])

function tokenizeIdentifier(input: string): string[] {
  return input
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((t) => t.length >= 2)
}

function collectKeywordTokens(paths: string[], domains: string[]): Set<string> {
  const tokens = new Set<string>()
  for (const domain of domains) {
    const lowered = domain.toLowerCase()
    tokens.add(lowered)
    tokens.add(lowered.replace(/[^a-z0-9]+/gu, ''))
    for (const tok of tokenizeIdentifier(domain)) {
      if (!PATH_BOILERPLATE_TOKENS.has(tok)) tokens.add(tok)
    }
  }
  for (const rel of paths) {
    for (const seg of rel.split(/[/.\\]+/u)) {
      const stripped = seg.replace(/\.[cm]?[jt]sx?$/u, '')
      if (!stripped) continue
      const compact = stripped.toLowerCase().replace(/[^a-z0-9]+/gu, '')
      if (compact.length >= 2 && !PATH_BOILERPLATE_TOKENS.has(compact)) {
        tokens.add(compact)
      }
      for (const tok of tokenizeIdentifier(stripped)) {
        if (!PATH_BOILERPLATE_TOKENS.has(tok)) tokens.add(tok)
      }
    }
  }
  return tokens
}

function matchesGlossaryPhrase(phrase: string, keywords: Set<string>): boolean {
  const trimmed = phrase.trim()
  if (!trimmed) return false
  const compact = trimmed.toLowerCase().replace(/[^a-z0-9]+/gu, '')
  if (compact.length >= 2 && keywords.has(compact)) return true

  const meaningful = tokenizeIdentifier(trimmed).filter((t) => !GLOSSARY_STOP_WORDS.has(t))
  if (meaningful.length === 0) return false
  if (meaningful.length === 1) return keywords.has(meaningful[0])

  const hits = meaningful.filter((t) => keywords.has(t)).length
  if (meaningful.length === 2) return hits === 2
  return hits >= 2
}

function loadGlossaryMatches(repoRoot: string, keywords: Set<string>, primaryDomains: Set<string>): GlossaryEntry[] {
  const glossaryAbs = path.join(repoRoot, 'docs/dev/glossary.md')
  if (!fs.existsSync(glossaryAbs)) return []
  const { content } = matter(fs.readFileSync(glossaryAbs, 'utf8'))
  const entries: GlossaryEntry[] = []
  for (const line of content.split(/\r?\n/u)) {
    const row = /^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*(?:\|\s*([^|]*?)\s*)?\|?$/u.exec(line)
    if (!row?.[1] || !row[2]) continue
    const term = row[1].replaceAll('`', '').trim()
    if (!term || /^[-:]+$/u.test(term) || /^(?:term|english|概念|术语)$/iu.test(term)) continue

    const owningCell = row[3] ?? ''
    const refDomainMatch = /\.\/references\/([^/]+)\//u.exec(owningCell)
    const owningDomain = refDomainMatch?.[1]?.toLowerCase() ?? null

    // Split primary term / slash variants / parenthesized aliases for exact token matching
    const candidates: string[] = []
    const parenMatch = /\(([^)]+)\)/u.exec(term)
    const withoutParen = term.replace(/\([^)]*\)/gu, '').trim()
    for (const part of withoutParen.split('/')) {
      if (part.trim()) candidates.push(part.trim())
    }
    if (parenMatch?.[1]) candidates.push(parenMatch[1].trim())

    const matchedByTokens = candidates.some((phrase) => matchesGlossaryPhrase(phrase, keywords))
    const matchedByPrimaryDomain = Boolean(owningDomain && primaryDomains.has(owningDomain))

    if (matchedByTokens || matchedByPrimaryDomain) {
      entries.push({ term, definition: row[2].trim() })
    }
  }
  return entries
}

function loadGuidelines(repoRoot: string): GuidelinePointer[] {
  const dirAbs = path.join(repoRoot, 'docs/dev/guidelines')
  if (!fs.existsSync(dirAbs)) return []
  const pointers: GuidelinePointer[] = []
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name.endsWith('.zh.md')) continue
    const rel = `docs/dev/guidelines/${entry.name}`
    const raw = fs.readFileSync(path.join(dirAbs, entry.name), 'utf8')
    const parsed = matter(raw)
    const h1 = /^#\s+(.+)$/mu.exec(parsed.content)?.[1]?.trim() ?? entry.name.replace(/\.md$/u, '')
    const description = typeof parsed.data.description === 'string' ? parsed.data.description.trim() : ''
    pointers.push({ path: rel, title: h1, description })
  }
  return pointers.sort((a, b) => a.path.localeCompare(b.path))
}

function domainFromDocPath(docPath: string): string | null {
  const match = /^docs\/dev\/references\/([^/]+)\//u.exec(normalize(docPath))
  return match?.[1] ?? null
}

function scanQuirksSafely(relPath: string, absPath: string, warnings: string[], sharedApi?: API): QuirkBlock[] {
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return []
  const content = fs.readFileSync(absPath, 'utf8')
  let result: ReturnType<typeof scanQuirksInSource>
  try {
    result = scanQuirksInSource(relPath, content, sharedApi)
  } catch {
    warnings.push(`degraded @quirk scan (regex fallback) for ${relPath}`)
    result = scanQuirksFallback(relPath, content)
  }
  for (const err of result.errors) {
    warnings.push(`malformed @quirk at ${err.file}:${err.startLine}: ${err.message}`)
  }
  return result.quirks
}

export function buildContextPack(
  options: { paths?: string[]; domain?: string; maxTokens?: number },
  repoRoot = ROOT
): ContextPack {
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS
  const warnings: string[] = []
  const targets = (options.paths ?? []).map(normalize).filter(Boolean)
  const oneHopSet = new Set<string>()
  const aliasTable = loadProjectAliases(repoRoot)

  using sharedApi = targets.length > 0 ? new API() : undefined
  if (targets.length > 0 && sharedApi) {
    for (const rel of targets) {
      const abs = path.resolve(repoRoot, rel)
      if (!fs.existsSync(abs)) {
        warnings.push(`target path does not exist: ${rel}`)
        continue
      }
      if (!fs.statSync(abs).isFile() || !/\.[cm]?[jt]sx?$/u.test(abs)) continue
      const content = fs.readFileSync(abs, 'utf8')
      const { specifiers, degraded } = extractStaticImportSpecifiers(sharedApi, abs, content)
      if (degraded) {
        warnings.push(`degraded import resolution for ${rel}; falling back to sources-index prefix match`)
        continue
      }
      const fileAliases = aliasesForFile(rel, aliasTable)
      for (const spec of specifiers) {
        const resolved = resolveImportSpecifier(repoRoot, abs, spec, fileAliases)
        if (resolved && !targets.includes(resolved) && !resolved.startsWith('node_modules/')) {
          oneHopSet.add(resolved)
        }
      }
    }
  }

  const oneHopImports = [...oneHopSet].sort()

  // Map target + 1-hop files through docs/dev/sources-index.json
  const sourcesIndexPath = path.join(repoRoot, 'docs/dev/sources-index.json')
  const domainScores = new Map<
    string,
    { explicit: boolean; directReadme: boolean; maxPrefixLen: number; directHit: boolean }
  >()
  const upsertScore = (
    domain: string | null,
    update: Partial<{ explicit: boolean; directReadme: boolean; maxPrefixLen: number; directHit: boolean }>
  ): void => {
    if (!domain) return
    const prev = domainScores.get(domain) ?? {
      explicit: false,
      directReadme: false,
      maxPrefixLen: 0,
      directHit: false
    }
    domainScores.set(domain, {
      explicit: prev.explicit || Boolean(update.explicit),
      directReadme: prev.directReadme || Boolean(update.directReadme),
      maxPrefixLen: Math.max(prev.maxPrefixLen, update.maxPrefixLen ?? 0),
      directHit: prev.directHit || Boolean(update.directHit)
    })
  }
  const relatedDocsSet = new Set<string>()

  if (options.domain) {
    upsertScore(options.domain, { explicit: true, directReadme: true, directHit: true })
  }

  if (fs.existsSync(sourcesIndexPath)) {
    const index = JSON.parse(fs.readFileSync(sourcesIndexPath, 'utf8')) as {
      documents: Array<{ path: string; sources: string[] }>
    }
    const sourcesByDoc = new Map<string, string[]>()
    for (const doc of index.documents) {
      sourcesByDoc.set(doc.path, doc.sources ?? [])
    }

    const longestMatchLen = (docPath: string, files: string[]): number => {
      let best = 0
      for (const src of sourcesByDoc.get(docPath) ?? []) {
        const cleanSrc = normalize(src)
        for (const file of files) {
          if (file === cleanSrc || file.startsWith(`${cleanSrc}/`)) {
            best = Math.max(best, cleanSrc.length)
          }
        }
      }
      return best
    }

    if (targets.length > 0) {
      for (const hit of findAffectedDocs(index, targets)) {
        relatedDocsSet.add(hit.document)
        const domain = domainFromDocPath(hit.document)
        const isReadme = hit.document === `docs/dev/references/${domain}/README.md`
        upsertScore(domain, {
          directHit: true,
          directReadme: isReadme,
          maxPrefixLen: longestMatchLen(hit.document, targets)
        })
      }
    }
    if (oneHopImports.length > 0) {
      for (const hit of findAffectedDocs(index, oneHopImports)) {
        relatedDocsSet.add(hit.document)
        upsertScore(domainFromDocPath(hit.document), {})
      }
    }
    if (options.domain) {
      const domainPrefix = `docs/dev/references/${options.domain}/`
      for (const doc of index.documents) {
        if (doc.path.startsWith(domainPrefix)) {
          relatedDocsSet.add(doc.path)
        }
      }
    }
  } else {
    warnings.push('docs/dev/sources-index.json not found; domain discovery limited')
  }

  const domainOrder = [...domainScores.entries()]
    .sort(([aName, a], [bName, b]) => {
      if (a.explicit !== b.explicit) return a.explicit ? -1 : 1
      if (a.directHit !== b.directHit) return a.directHit ? -1 : 1
      if (a.directReadme !== b.directReadme) return a.directReadme ? -1 : 1
      if (a.maxPrefixLen !== b.maxPrefixLen) return b.maxPrefixLen - a.maxPrefixLen
      return aName.localeCompare(bName)
    })
    .map(([name]) => name)

  const topScore = domainOrder[0] ? domainScores.get(domainOrder[0]) : undefined
  const isPrimaryDomain = (domain: string): boolean => {
    const score = domainScores.get(domain)
    if (!score || !topScore || !score.directHit) return false
    if (score.explicit) return true
    return score.directReadme === topScore.directReadme && score.maxPrefixLen === topScore.maxPrefixLen
  }

  const domainContracts: DomainContractSummary[] = []
  for (const domain of domainOrder) {
    const summary = parseDomainReadme(repoRoot, domain)
    if (summary) domainContracts.push({ ...summary, primary: isPrimaryDomain(domain) })
  }

  const targetQuirks: QuirkBlock[] = []
  for (const rel of targets) {
    targetQuirks.push(...scanQuirksSafely(rel, path.resolve(repoRoot, rel), warnings, sharedApi))
  }

  const importedQuirks: QuirkBlock[] = []
  for (const rel of oneHopImports) {
    importedQuirks.push(...scanQuirksSafely(rel, path.resolve(repoRoot, rel), warnings, sharedApi))
  }

  const keywords = collectKeywordTokens([...targets, ...oneHopImports], domainOrder)
  const primaryDomains = new Set(domainOrder.filter((d) => isPrimaryDomain(d)).map((d) => d.toLowerCase()))

  const glossary = loadGlossaryMatches(repoRoot, keywords, primaryDomains)
  const guidelines = loadGuidelines(repoRoot)
  const relatedDocs = [...relatedDocsSet].sort()

  const pack: ContextPack = {
    targets,
    domains: domainOrder,
    oneHopImports,
    domainContracts,
    targetQuirks,
    importedQuirks,
    glossary,
    guidelines,
    relatedDocs,
    warnings,
    omitted: [],
    estimatedTokens: 0,
    maxTokens
  }

  const rendered = renderContextPack(pack)
  pack.estimatedTokens = rendered.tokens
  pack.omitted = rendered.omitted
  return pack
}

function truncateToTokenBudget(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text
  const suffix = '…'
  const chars = [...text]
  let lo = 0
  let hi = chars.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const candidate = `${chars.slice(0, mid).join('')}${suffix}`
    if (estimateTokens(candidate) <= maxTokens) lo = mid
    else hi = mid - 1
  }
  return lo > 0 ? `${chars.slice(0, lo).join('')}${suffix}` : ''
}

function buildBudgetedHeader(pack: ContextPack, maxTokens: number, omitted: string[]): string {
  const baseHeader = `# Context Pack\n\n`
  const lines: string[] = []
  const targetsLine = `- Targets: ${pack.targets.length ? pack.targets.map((t) => `\`${t}\``).join(', ') : '(domain query)'}`
  const domainsLine = `- Domains: ${pack.domains.length ? pack.domains.map((d) => `\`${d}\``).join(', ') : '(none matched)'}`
  const warningsLine = pack.warnings.length > 0 ? `- Warnings: ${pack.warnings.join('; ')}` : null

  let current = baseHeader
  for (const [label, line] of [
    ['targets', targetsLine],
    ['domains', domainsLine],
    ...(warningsLine ? [['warnings', warningsLine] as const] : [])
  ]) {
    const next = `${current}${line}\n`
    if (estimateTokens(next) <= maxTokens) {
      current = next
      lines.push(line)
    } else {
      const remaining = maxTokens - estimateTokens(current) - 1
      if (remaining > 6) {
        const clipped = truncateToTokenBudget(line, remaining)
        if (clipped) {
          current += `${clipped}\n`
          omitted.push(`${label} (truncated)`)
          continue
        }
      }
      omitted.push(label)
    }
  }
  return current
}

/**
 * Renders the context pack within `pack.maxTokens` following INV-CTX-10 strict priority:
 * 1. Owning domain INV-* & tombstones & ownership
 * 2. Target-file @quirk blocks
 * 3. 1-hop imported @quirk blocks
 * 4. Glossary terms & Guidelines pointers
 * 5. Related reference docs & 1-hop imports
 */
export function renderContextPack(pack: ContextPack): { markdown: string; tokens: number; omitted: string[] } {
  const maxTokens = pack.maxTokens
  const omitted: string[] = []
  let output = buildBudgetedHeader(pack, maxTokens, omitted)

  interface SectionBlock {
    label: string
    pointer: string
    text: string
  }

  const blocks: SectionBlock[] = []

  const buildContractBlock = (contract: DomainContractSummary): SectionBlock | null => {
    const lines: string[] = [`\n## Domain: ${contract.domain} (\`${contract.readmePath}\`)`]
    if (contract.invariants.length > 0) {
      lines.push('### Invariants')
      for (const inv of contract.invariants) lines.push(`- ${inv}`)
    }
    if (contract.tombstones.length > 0) {
      lines.push('### Deprecated & Anti-patterns')
      for (const t of contract.tombstones) lines.push(`- ${t}`)
    }
    if (contract.ownership.length > 0) {
      lines.push('### Ownership')
      for (const o of contract.ownership) lines.push(`- ${o}`)
    }
    if (lines.length <= 1) return null
    return { label: `domain:${contract.domain}`, pointer: contract.readmePath, text: `${lines.join('\n')}\n` }
  }

  const primaryContracts = pack.domainContracts.filter((c) => c.primary !== false)
  const secondaryContracts = pack.domainContracts.filter((c) => c.primary === false)

  // Priority 1: Primary owning domain invariants, tombstones, ownership
  for (const contract of primaryContracts) {
    const block = buildContractBlock(contract)
    if (block) blocks.push(block)
  }

  // Priority 2: Target @quirk blocks
  if (pack.targetQuirks.length > 0) {
    const lines = ['\n## Target Quirks (`@quirk`)']
    for (const q of pack.targetQuirks) {
      lines.push(`- \`${q.file}:${q.startLine}\` — **${q.quirk}** | why: ${q.why} | revisit: ${q.revisit}`)
    }
    blocks.push({
      label: 'target-quirks',
      pointer: pack.targetQuirks.map((q) => `${q.file}:${q.startLine}`).join(', '),
      text: `${lines.join('\n')}\n`
    })
  }

  // Priority 3: 1-hop imported @quirk blocks
  for (const q of pack.importedQuirks) {
    blocks.push({
      label: `import-quirk:${q.file}:${q.startLine}`,
      pointer: `${q.file}:${q.startLine} (@quirk)`,
      text: `\n- 1-hop \`${q.file}:${q.startLine}\` — **${q.quirk}** | why: ${q.why} | revisit: ${q.revisit}\n`
    })
  }

  // Priority 4: Glossary & Guidelines
  if (pack.glossary.length > 0) {
    const lines = ['\n## Glossary']
    for (const g of pack.glossary) lines.push(`- **${g.term}**: ${g.definition}`)
    blocks.push({ label: 'glossary', pointer: 'docs/dev/glossary.md', text: `${lines.join('\n')}\n` })
  }

  if (pack.guidelines.length > 0) {
    const lines = ['\n## Guidelines']
    for (const g of pack.guidelines) {
      lines.push(`- \`${g.path}\` — ${g.title}${g.description ? `: ${g.description}` : ''}`)
    }
    blocks.push({ label: 'guidelines', pointer: 'docs/dev/guidelines/', text: `${lines.join('\n')}\n` })
  }

  // Priority 5: Secondary / 1-hop domain contracts
  for (const contract of secondaryContracts) {
    const block = buildContractBlock(contract)
    if (block) blocks.push(block)
  }

  // Priority 5: Related reference docs & 1-hop import list
  if (pack.relatedDocs.length > 0) {
    const lines = ['\n## Related Reference Docs']
    for (const doc of pack.relatedDocs) lines.push(`- \`${doc}\``)
    blocks.push({
      label: 'related-docs',
      pointer: `${pack.relatedDocs.length} reference doc(s)`,
      text: `${lines.join('\n')}\n`
    })
  }

  if (pack.oneHopImports.length > 0) {
    const lines = ['\n## 1-Hop Imports']
    for (const imp of pack.oneHopImports) lines.push(`- \`${imp}\``)
    blocks.push({
      label: 'one-hop-imports',
      pointer: `${pack.oneHopImports.length} 1-hop import(s)`,
      text: `${lines.join('\n')}\n`
    })
  }

  // Reserve a small footer allowance if anything is omitted
  for (const block of blocks) {
    const candidate = output + block.text
    const reserveForFooter = omitted.length > 0 ? 40 : 25
    if (estimateTokens(candidate) + reserveForFooter <= maxTokens) {
      output = candidate
    } else {
      // If a single high-priority block alone overflows, truncate its lines to fit remaining tokens.
      const remainingTokens = maxTokens - estimateTokens(output) - reserveForFooter
      if (remainingTokens > 30 && block.label.startsWith('domain:')) {
        const lines = block.text.split('\n')
        let partial = ''
        for (const line of lines) {
          if (estimateTokens(partial + line + '\n') <= remainingTokens) {
            partial += `${line}\n`
          } else {
            omitted.push(`${block.pointer} (partial)`)
            break
          }
        }
        if (partial.trim()) output += partial
      } else {
        omitted.push(block.pointer)
      }
    }
  }

  if (omitted.length > 0) {
    const footer = `\n## Omitted (budget exceeded)\n- ${omitted.join('\n- ')}\n`
    if (estimateTokens(output + footer) <= maxTokens) {
      output += footer
    } else {
      const compact = `\n<!-- Omitted (${omitted.length} items; budget ${maxTokens} tokens) -->\n`
      if (estimateTokens(output + compact) <= maxTokens) output += compact
    }
  }

  if (estimateTokens(output) > maxTokens) {
    output = `${truncateToTokenBudget(output, maxTokens)}\n`
  }

  return { markdown: output, tokens: estimateTokens(output), omitted }
}

/**
 * Serializes a ContextPack as JSON guaranteed to fit within `pack.maxTokens`,
 * dropping lower-priority sections first in INV-CTX-10 order.
 */
export function renderContextPackJson(pack: ContextPack): {
  json: string
  pack: ContextPack
  tokens: number
} {
  const maxTokens = pack.maxTokens
  const out: ContextPack = {
    targets: [...pack.targets],
    domains: [...pack.domains],
    oneHopImports: [...pack.oneHopImports],
    domainContracts: pack.domainContracts.map((c) => ({
      ...c,
      ownership: [...c.ownership],
      invariants: [...c.invariants],
      tombstones: [...c.tombstones]
    })),
    targetQuirks: pack.targetQuirks.map((q) => ({ ...q })),
    importedQuirks: pack.importedQuirks.map((q) => ({ ...q })),
    glossary: pack.glossary.map((g) => ({ ...g })),
    guidelines: pack.guidelines.map((g) => ({ ...g })),
    relatedDocs: [...pack.relatedDocs],
    warnings: [...pack.warnings],
    omitted: [],
    estimatedTokens: 0,
    maxTokens
  }

  const measure = (): { text: string; tokens: number } => {
    const text = `${JSON.stringify(out, null, 2)}\n`
    return { text, tokens: estimateTokens(text) }
  }

  const recordOmitted = (label: string): void => {
    if (!out.omitted.includes(label)) out.omitted.push(label)
  }

  // Drop sections from lowest priority to highest (reverse INV-CTX-10 order)
  const dropSteps: Array<() => boolean> = [
    () => {
      if (out.oneHopImports.length === 0) return false
      recordOmitted(`${out.oneHopImports.length} 1-hop import(s)`)
      out.oneHopImports = []
      return true
    },
    () => {
      if (out.relatedDocs.length === 0) return false
      recordOmitted(`${out.relatedDocs.length} reference doc(s)`)
      out.relatedDocs = []
      return true
    },
    () => {
      const idx = out.domainContracts.findIndex((c) => c.primary === false)
      if (idx < 0) return false
      const [removed] = out.domainContracts.splice(idx, 1)
      recordOmitted(removed.readmePath)
      return true
    },
    () => {
      if (out.guidelines.length === 0) return false
      recordOmitted('docs/dev/guidelines/')
      out.guidelines = []
      return true
    },
    () => {
      if (out.glossary.length === 0) return false
      recordOmitted('docs/dev/glossary.md')
      out.glossary = []
      return true
    },
    () => {
      if (out.importedQuirks.length === 0) return false
      const removed = out.importedQuirks.pop()!
      recordOmitted(`${removed.file}:${removed.startLine} (@quirk)`)
      return true
    },
    () => {
      if (out.targetQuirks.length === 0) return false
      const removed = out.targetQuirks.pop()!
      recordOmitted(`${removed.file}:${removed.startLine} (@quirk)`)
      return true
    },
    () => {
      // Trim primary domain contracts gradually: ownership -> tombstones -> invariants -> contract
      for (let i = out.domainContracts.length - 1; i >= 0; i -= 1) {
        const c = out.domainContracts[i]
        if (c.ownership.length > 0) {
          c.ownership.pop()
          recordOmitted(`${c.readmePath} (partial)`)
          return true
        }
        if (c.tombstones.length > 0) {
          c.tombstones.pop()
          recordOmitted(`${c.readmePath} (partial)`)
          return true
        }
        if (c.invariants.length > 0) {
          c.invariants.pop()
          recordOmitted(`${c.readmePath} (partial)`)
          return true
        }
        out.domainContracts.splice(i, 1)
        recordOmitted(c.readmePath)
        return true
      }
      return false
    },
    () => {
      if (out.warnings.length === 0) return false
      out.warnings.pop()
      recordOmitted('warnings')
      return true
    },
    () => {
      if (out.targets.length <= 1) return false
      out.targets.pop()
      recordOmitted('targets')
      return true
    },
    () => {
      if (out.domains.length <= 1) return false
      out.domains.pop()
      recordOmitted('domains')
      return true
    },
    () => {
      if (out.omitted.length <= 1) return false
      const count = out.omitted.length
      out.omitted = [`${count} items omitted (budget ${maxTokens})`]
      return true
    },
    () => {
      if (out.targets.length === 0 && out.domains.length === 0 && out.omitted.length === 0) return false
      out.targets = []
      out.domains = []
      out.omitted = []
      return true
    }
  ]

  while (measure().tokens > maxTokens) {
    let progressed = false
    for (const step of dropSteps) {
      if (step()) {
        progressed = true
        break
      }
    }
    if (!progressed) break
  }

  // Use compact JSON if pretty-printed still slightly exceeds a very tight budget (e.g. 100 tokens)
  let json = `${JSON.stringify(out, null, 2)}\n`
  let tokens = estimateTokens(json)
  if (tokens > maxTokens) {
    json = `${JSON.stringify(out)}\n`
    tokens = estimateTokens(json)
  }
  out.estimatedTokens = tokens
  // Re-serialize once with final estimatedTokens; fall back to compact if digit width crossed the line
  json = `${JSON.stringify(out, null, 2)}\n`
  tokens = estimateTokens(json)
  if (tokens > maxTokens) {
    json = `${JSON.stringify(out)}\n`
    tokens = estimateTokens(json)
    out.estimatedTokens = tokens
    json = `${JSON.stringify(out)}\n`
    tokens = estimateTokens(json)
  }

  return { json, pack: out, tokens }
}

const main = (): void => {
  try {
    const { values, positionals } = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      strict: true,
      options: {
        domain: { type: 'string' },
        'max-tokens': { type: 'string' },
        json: { type: 'boolean', default: false }
      }
    })

    if (positionals.length === 0 && !values.domain) {
      console.error('Usage: pnpm context <path...> | --domain <domain> [--max-tokens 1500] [--json]')
      process.exitCode = 2
      return
    }

    const maxTokens = values['max-tokens'] ? Number(values['max-tokens']) : DEFAULT_MAX_TOKENS
    if (!Number.isInteger(maxTokens) || maxTokens < 100) {
      console.error('context: --max-tokens must be an integer >= 100')
      process.exitCode = 2
      return
    }

    const pack = buildContextPack({ paths: positionals, domain: values.domain, maxTokens })
    if (values.json) {
      const renderedJson = renderContextPackJson(pack)
      process.stdout.write(renderedJson.json)
    } else {
      const rendered = renderContextPack(pack)
      process.stdout.write(rendered.markdown)
    }
  } catch (error) {
    console.error(`context: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

if (require.main === module) main()
