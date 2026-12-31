import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_ROOT = join(PACKAGE_ROOT, 'src')
const DIST_ROOT = join(PACKAGE_ROOT, 'dist')

const FORBIDDEN_IMPORTS = [
  /^node:/,
  /^(?:fs|path|crypto|util|http|https|stream|url|events|buffer|async_hooks|child_process|os|net|tls)(?:\/|$)/,
  /^electron(?:\/|$)/,
  /^undici(?:\/|$)/,
  /^sharp(?:\/|$)/,
  /^@shared(?:\/|$)/,
  /^@main(?:\/|$)/,
  /^@application(?:\/|$)/,
  /^@logger(?:\/|$)/,
  /^react-native(?:\/|$)/,
  /^expo(?:[-/]|$)/
]

const FORBIDDEN_SDK_IMPORTS = [/^ai(?:\/|$)/, /^@ai-sdk\//]

const ZERO_SDK_SRC_PREFIXES = [
  'src/types.ts',
  'src/types/',
  'src/route.ts',
  'src/route/',
  'src/routing.ts',
  'src/routing/'
]
const ZERO_SDK_DIST_FILES = new Set([
  'dist/types.mjs',
  'dist/types.cjs',
  'dist/route.mjs',
  'dist/route.cjs',
  'dist/routing.mjs',
  'dist/routing.cjs'
])

const FORBIDDEN_PATTERNS = [
  { label: 'global Buffer', regex: /\bBuffer\b/g },
  { label: '__dirname', regex: /\b__dirname\b/g },
  { label: '__filename', regex: /\b__filename\b/g },
  { label: 'process.env', regex: /\bprocess\.env\b/g },
  { label: 'crypto.subtle', regex: /\bcrypto\.subtle\b/g },
  { label: 'import.meta', regex: /\bimport\.meta\b/g }
]

function walk(dir, filter) {
  const files = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue
      files.push(...walk(full, filter))
    } else if (filter(full)) {
      files.push(full)
    }
  }
  return files
}

function stripCommentsAndStrings(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

function collectSpecifiers(content, includeTypeOnly = true) {
  const specifiers = []
  const patterns = [
    includeTypeOnly
      ? /(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+['"]([^'"]+)['"]/g
      : /(?:import|export)\s+(?!type\b)[\s\S]*?\bfrom\s+['"]([^'"]+)['"]/g,
    /\bimport\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  ]
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      specifiers.push(match[1])
    }
  }
  return specifiers
}

function isZeroSdkFile(rel) {
  const normalized = rel.replace(/\\/g, '/')
  return ZERO_SDK_DIST_FILES.has(normalized) || ZERO_SDK_SRC_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

const failures = []

const srcFiles = walk(
  SRC_ROOT,
  (file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.endsWith('.spec.ts')
)
const distFiles = statSync(DIST_ROOT, { throwIfNoEntry: false })?.isDirectory()
  ? walk(DIST_ROOT, (file) => file.endsWith('.mjs') || file.endsWith('.cjs'))
  : []

if (distFiles.length === 0) {
  failures.push('dist/ has no built .mjs/.cjs artifacts; run pnpm build first')
}

for (const file of [...srcFiles, ...distFiles]) {
  const raw = readFileSync(file, 'utf8')
  const stripped = stripCommentsAndStrings(raw)
  const rel = relative(PACKAGE_ROOT, file)

  for (const spec of collectSpecifiers(stripped, true)) {
    if (FORBIDDEN_IMPORTS.some((rule) => rule.test(spec))) {
      failures.push(`${rel}: forbidden import "${spec}"`)
    }
  }

  if (isZeroSdkFile(rel)) {
    for (const spec of collectSpecifiers(stripped, false)) {
      if (FORBIDDEN_SDK_IMPORTS.some((rule) => rule.test(spec))) {
        failures.push(`${rel}: zero-SDK subpath must not have runtime import "${spec}"`)
      }
    }
  }

  for (const { label, regex } of FORBIDDEN_PATTERNS) {
    regex.lastIndex = 0
    if (regex.test(stripped)) {
      failures.push(`${rel}: forbidden token (${label})`)
    }
  }
}

if (failures.length > 0) {
  console.error('Portable boundary check failed for @cherrystudio/model-runtime:')
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}

console.log(
  `check:boundaries passed (${srcFiles.length} source files, ${distFiles.length} built bundles; zero Node/RN/SDK violations)`
)
