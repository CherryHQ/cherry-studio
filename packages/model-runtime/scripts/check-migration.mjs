import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(PACKAGE_ROOT, '..', '..')
const MANIFEST_PATH = join(PACKAGE_ROOT, 'scripts', 'migration-manifest.json')
const VALID_STATUSES = new Set(['sunk', 'adapter', 'pending', 'desktop-only'])

function targetSubpath(target) {
  const rel = target.slice('packages/model-runtime/src/'.length)
  const firstSegment = rel.split('/')[0].replace(/\.tsx?$/, '')
  return `@cherrystudio/model-runtime/${firstSegment}`
}

function collectExportedNames(targetContent) {
  const names = new Set()
  for (const match of targetContent.matchAll(
    /\bexport\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g
  )) {
    names.add(match[1])
  }
  for (const match of targetContent.matchAll(/\bexport\s+(?:type\s+)?\{([^}]+)\}/g)) {
    for (const part of match[1].split(',')) {
      const cleaned = part.replace(/\btype\s+/g, '').trim()
      if (!cleaned) continue
      const alias = cleaned
        .split(/\s+as\s+/)
        .pop()
        .trim()
      if (alias) names.add(alias)
    }
  }
  return names
}

function collectImportedBindings(fileContent, expectedSpecifiers) {
  const symbols = []
  let hasNamespaceOrStar = false
  const regex = /(?:import|export)\s+(?:type\s+)?(\*[^;]*?|\{[^}]+\}|[A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]/g
  for (const match of fileContent.matchAll(regex)) {
    const [, clause, specifier] = match
    if (!expectedSpecifiers.has(specifier)) continue
    if (clause.trim().startsWith('*')) {
      hasNamespaceOrStar = true
      continue
    }
    const braced = clause.match(/\{([^}]+)\}/)
    if (!braced) continue
    for (const part of braced[1].split(',')) {
      const cleaned = part.replace(/\btype\s+/g, '').trim()
      if (!cleaned) continue
      const imported = cleaned.split(/\s+as\s+/)[0].trim()
      if (imported) symbols.push(imported)
    }
  }
  return { symbols, hasNamespaceOrStar }
}

function walkRoot(relRoot) {
  const full = join(REPO_ROOT, relRoot)
  if (!existsSync(full)) return []
  const stat = statSync(full)
  if (stat.isFile()) return [relRoot]

  const files = []
  for (const entry of readdirSync(full)) {
    if (entry === '__tests__' || entry === 'test_utils' || entry === 'node_modules') continue
    const childRel = `${relRoot}/${entry}`
    const childFull = join(REPO_ROOT, childRel)
    const childStat = statSync(childFull)
    if (childStat.isDirectory()) {
      files.push(...walkRoot(childRel))
    } else if (childRel.endsWith('.ts') && !childRel.endsWith('.test.ts') && !childRel.endsWith('.spec.ts')) {
      files.push(childRel)
    }
  }
  return files
}

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
const discovered = manifest.roots.flatMap((root) => walkRoot(root)).sort()
const discoveredSet = new Set(discovered)
const entries = manifest.files ?? {}
const manifestKeys = Object.keys(entries).sort()
const manifestSet = new Set(manifestKeys)

const errors = []

for (const file of discovered) {
  if (!manifestSet.has(file)) {
    errors.push(`Unclassified file missing from migration-manifest.json: ${file}`)
  }
}

for (const file of manifestKeys) {
  if (!discoveredSet.has(file)) {
    errors.push(`Stale entry in migration-manifest.json (file no longer on disk): ${file}`)
    continue
  }

  const entry = entries[file]
  if (!entry || !VALID_STATUSES.has(entry.status)) {
    errors.push(`Invalid status for ${file}: ${String(entry?.status)}`)
    continue
  }

  if (entry.status === 'sunk' || entry.status === 'adapter') {
    const targetFull = typeof entry.target === 'string' ? join(REPO_ROOT, entry.target) : ''
    const targetExists =
      typeof entry.target === 'string' &&
      entry.target.startsWith('packages/model-runtime/src/') &&
      existsSync(targetFull)
    if (typeof entry.target !== 'string' || !entry.target.startsWith('packages/model-runtime/src/')) {
      errors.push(`${file} (${entry.status}) must specify a target under packages/model-runtime/src/`)
    } else if (!targetExists) {
      errors.push(`${file} target does not exist: ${entry.target}`)
    }
    const content = readFileSync(join(REPO_ROOT, file), 'utf8')
    if (!content.includes('@cherrystudio/model-runtime')) {
      errors.push(`${file} is marked "${entry.status}" but does not import "@cherrystudio/model-runtime"`)
    } else if (targetExists) {
      const expectedSpecs = new Set([targetSubpath(entry.target), '@cherrystudio/model-runtime'])
      const { symbols, hasNamespaceOrStar } = collectImportedBindings(content, expectedSpecs)
      const exported = collectExportedNames(readFileSync(targetFull, 'utf8'))
      if (
        !hasNamespaceOrStar &&
        (symbols.length === 0 || (exported.size > 0 && !symbols.some((sym) => exported.has(sym))))
      ) {
        errors.push(
          `${file} does not import any exported symbol from ${entry.target} via ${targetSubpath(entry.target)}`
        )
      }
    }
  } else if (entry.status === 'pending') {
    if (typeof entry.phase !== 'string' || entry.phase.length === 0) {
      errors.push(`${file} (pending) must specify a target phase`)
    }
    if (file.startsWith('src/main/ai/runtime/aiSdk/params/features/')) {
      errors.push(`${file} under params/features/ cannot remain pending after Phase 1B`)
    }
    if (file.startsWith('src/main/ai/provider/custom/')) {
      errors.push(`${file} under provider/custom/ cannot remain pending after Phase 1B-2`)
    }
  } else if (entry.status === 'desktop-only') {
    if (typeof entry.reason !== 'string' || entry.reason.trim().length === 0) {
      errors.push(`${file} (desktop-only) must include a concise reason`)
    }
  }
}

if (errors.length > 0) {
  console.error('Migration ledger check failed:')
  for (const err of errors) console.error(`  - ${err}`)
  process.exit(1)
}

const counts = { sunk: 0, adapter: 0, pending: 0, 'desktop-only': 0 }
for (const file of manifestKeys) {
  counts[entries[file].status] += 1
}

console.log(
  `check:migration passed (${manifestKeys.length} tracked files across ${manifest.roots.length} roots: ` +
    `sunk=${counts.sunk}, adapter=${counts.adapter}, pending=${counts.pending}, desktop-only=${counts['desktop-only']}; params/features pending=0, provider/custom pending=0)`
)
