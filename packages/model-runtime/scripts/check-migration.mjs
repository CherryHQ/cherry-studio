import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(PACKAGE_ROOT, '..', '..')
const MANIFEST_PATH = join(PACKAGE_ROOT, 'scripts', 'migration-manifest.json')
const VALID_STATUSES = new Set(['sunk', 'adapter', 'pending', 'desktop-only'])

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
    if (typeof entry.target !== 'string' || !entry.target.startsWith('packages/model-runtime/src/')) {
      errors.push(`${file} (${entry.status}) must specify a target under packages/model-runtime/src/`)
    } else if (!existsSync(join(REPO_ROOT, entry.target))) {
      errors.push(`${file} target does not exist: ${entry.target}`)
    }
    const content = readFileSync(join(REPO_ROOT, file), 'utf8')
    if (!content.includes('@cherrystudio/model-runtime')) {
      errors.push(`${file} is marked "${entry.status}" but does not import "@cherrystudio/model-runtime"`)
    }
  } else if (entry.status === 'pending') {
    if (typeof entry.phase !== 'string' || entry.phase.length === 0) {
      errors.push(`${file} (pending) must specify a target phase`)
    }
    if (file.startsWith('src/main/ai/runtime/aiSdk/params/features/')) {
      errors.push(`${file} under params/features/ cannot remain pending after Phase 1B`)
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
    `sunk=${counts.sunk}, adapter=${counts.adapter}, pending=${counts.pending}, desktop-only=${counts['desktop-only']}; params/features pending=0)`
)
