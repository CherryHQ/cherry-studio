const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const { MAIN_DOMAINS } = require('./main-domains')

const BUNDLE_CACHE_VERSION = 2

const EXTERNAL_ICON_EXCLUDE_PATHS = [
  'packages/ui/src/components/icons/models/loaders.ts',
  'packages/ui/src/components/icons/models/*',
  'packages/ui/src/components/icons/providers/catalog.ts',
  'packages/ui/src/components/icons/providers/loaders.ts'
]

const SHARED_BUILD_INPUTS = [
  'electron.vite.config.ts',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.node-version',
  'patches',
  'tsconfig.json',
  'scripts/checkChunkExports.ts',
  'scripts/claudeCodeBinaryManifest.ts',
  'scripts/uiContract',
  'scripts/release/release-metadata.js',
  'scripts/release/hotfix-release-notes.js'
]

const RENDERER_SHARED_INPUTS = [
  ...SHARED_BUILD_INPUTS,
  'tsconfig.web.json',
  'src/renderer',
  'src/shared',
  'packages/aiCore',
  'packages/ai-sdk-provider',
  'packages/extension-table-plus',
  'packages/file-preview',
  'packages/gen-ui-protocol',
  'packages/provider-registry',
  'packages/remote-protocol',
  'packages/remote-transport',
  'packages/ui',
  'packages/web-search',
  'packages/agent-behavior',
  'packages/agent-runtime*'
]

const RENDERER_ENV_KEYS = [
  'RENDERER_VITE_AIHUBMIX_SECRET',
  'RENDERER_VITE_PPIO_APP_SECRET',
  'SENTRY_SOURCE_MAP_UPLOAD',
  'SENTRY_ORG',
  'SENTRY_PROJECT'
]

const MAIN_DOMAIN_UNITS = [...MAIN_DOMAINS]
  .sort((a, b) => Number(b.requiresAgentRuntimes) - Number(a.requiresAgentRuntimes))
  .map((domain) => ({
    name: domain.unitName,
    domainName: domain.name,
    stageDir: domain.unitName,
    mergeInto: 'out/main-domains',
    requiresAgentRuntimes: domain.requiresAgentRuntimes,
    hasSecrets: false,
    excludeFromCache: [],
    inputPaths: [
      ...SHARED_BUILD_INPUTS,
      'electron.vite.main-domains.config.ts',
      'scripts/mainDomainGuard.ts',
      'scripts/release/main-domains.js',
      'tsconfig.node.json',
      ...domain.inputPaths
    ],
    excludeInputPaths: domain.excludePaths,
    envKeys: ['SENTRY_SOURCE_MAP_UPLOAD', 'SENTRY_ORG', 'SENTRY_PROJECT']
  }))

const BUNDLE_UNITS = [
  {
    name: 'renderer-main',
    stageDir: 'renderer-main',
    mergeInto: 'out/renderer',
    requiresAgentRuntimes: true,
    hasSecrets: true,
    excludeFromCache: ['release-metadata.js'],
    inputPaths: RENDERER_SHARED_INPUTS,
    excludeInputPaths: [
      'src/renderer/windows/quickAssistant',
      'src/renderer/windows/selection',
      'src/renderer/windows/databaseUpgrade',
      'src/renderer/windows/legacyUpgrade',
      'src/renderer/windows/userDataRelocation',
      'src/renderer/windows/screenshot',
      ...EXTERNAL_ICON_EXCLUDE_PATHS
    ],
    envKeys: RENDERER_ENV_KEYS
  },
  {
    name: 'main',
    outDir: 'out/main',
    requiresAgentRuntimes: true,
    hasSecrets: true,
    excludeFromCache: [],
    inputPaths: [
      ...SHARED_BUILD_INPUTS,
      'tsconfig.node.json',
      'src/main',
      'src/shared',
      'packages/aiCore',
      'packages/ai-sdk-provider',
      'packages/provider-registry',
      'packages/web-search',
      'packages/ui/src/styles',
      'packages/ui/scripts/build-theme-css.ts',
      'packages/agent-behavior',
      'packages/agent-runtime*',
      'packages/gen-ui-protocol',
      'packages/remote-protocol',
      'packages/remote-transport',
      'packages/sandbox',
      'scripts/release/main-domains.js',
      'native/selection-panel/build.js',
      'native/external-app/build.cjs'
    ],
    excludeInputPaths: MAIN_DOMAINS.map((domain) => domain.dir),
    envKeys: [
      'MAIN_VITE_CHERRYAI_CLIENT_SECRET',
      'MAIN_VITE_CHERRY_CLOUD_CLIENT_SECRET',
      'MAIN_VITE_CHERRY_CLOUD_API_ORIGIN',
      'MAIN_VITE_MINERU_API_KEY',
      'SENTRY_SOURCE_MAP_UPLOAD',
      'SENTRY_ORG',
      'SENTRY_PROJECT'
    ]
  },
  {
    name: 'renderer-aux',
    stageDir: 'renderer-aux',
    mergeInto: 'out/renderer',
    requiresAgentRuntimes: true,
    hasSecrets: true,
    excludeFromCache: ['release-metadata.js'],
    inputPaths: RENDERER_SHARED_INPUTS,
    excludeInputPaths: [
      'src/renderer/windows/main',
      'src/renderer/windows/subWindow',
      'src/renderer/routes',
      'src/renderer/routeTree.gen.ts',
      ...EXTERNAL_ICON_EXCLUDE_PATHS
    ],
    envKeys: RENDERER_ENV_KEYS
  },
  {
    name: 'ui-icons',
    outDir: 'out/ui-icons',
    requiresAgentRuntimes: false,
    hasSecrets: false,
    excludeFromCache: [],
    inputPaths: [
      'vite.ui-icons.config.ts',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      '.node-version',
      'patches',
      'tsconfig.json',
      'packages/ui/package.json',
      'packages/ui/src/components/icons/models',
      'packages/ui/src/components/icons/providers',
      'packages/ui/src/components/icons/types.ts'
    ],
    excludeInputPaths: [],
    envKeys: []
  },
  {
    name: 'utility-process',
    outDir: 'out/utility-process',
    requiresAgentRuntimes: true,
    hasSecrets: false,
    excludeFromCache: [],
    inputPaths: [
      ...SHARED_BUILD_INPUTS,
      'electron.vite.entries.config.ts',
      'tsconfig.node.json',
      'src/main',
      'src/shared',
      'packages/aiCore',
      'packages/ai-sdk-provider',
      'packages/provider-registry',
      'packages/web-search',
      'packages/agent-behavior',
      'packages/agent-runtime*',
      'scripts/utilityProcessEntryGuard.ts'
    ],
    excludeInputPaths: [],
    envKeys: ['SENTRY_SOURCE_MAP_UPLOAD', 'SENTRY_ORG', 'SENTRY_PROJECT']
  },
  ...MAIN_DOMAIN_UNITS,
  {
    name: 'preload',
    outDir: 'out/preload',
    requiresAgentRuntimes: false,
    hasSecrets: false,
    excludeFromCache: [],
    inputPaths: [...SHARED_BUILD_INPUTS, 'tsconfig.node.json', 'src/preload', 'src/shared', 'packages/web-search'],
    excludeInputPaths: [],
    envKeys: ['SENTRY_SOURCE_MAP_UPLOAD', 'SENTRY_ORG', 'SENTRY_PROJECT']
  },
  {
    name: 'pi-acp',
    outDir: 'out/pi-acp',
    requiresAgentRuntimes: false,
    hasSecrets: false,
    excludeFromCache: [],
    inputPaths: [
      'electron.vite.pi.config.ts',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      '.node-version',
      'patches',
      'packages/agent-runtime-pi-acp/package.json'
    ],
    excludeInputPaths: [],
    envKeys: []
  }
]

function isIgnoredInputPath(relPosix) {
  const segments = relPosix.split('/')
  if (segments.some((segment) => segment === 'node_modules' || segment === 'dist' || segment === '__tests__')) {
    return true
  }
  if (segments[0] === 'packages' && segments[2] === 'tests') {
    return true
  }
  const base = segments[segments.length - 1]
  if (base === 'README.md' || base === 'README.zh.md' || base.endsWith('.i18n.yaml')) {
    return true
  }
  return /\.(?:test|spec|bench)\.[^.]+$/i.test(base)
}

function isExcludedUnitPath(relPosix, isDir, excludeRules) {
  for (const rule of excludeRules) {
    if (rule.endsWith('/*')) {
      const parent = rule.slice(0, -2)
      if (relPosix.startsWith(`${parent}/`) && (isDir || relPosix.slice(parent.length + 1).includes('/'))) {
        return true
      }
    } else if (relPosix === rule || relPosix.startsWith(`${rule}/`)) {
      return true
    }
  }
  return false
}

function normalizePackageManifest(content) {
  const parsed = JSON.parse(content)
  return JSON.stringify({
    name: parsed.name ?? null,
    dependencies: parsed.dependencies ?? null,
    devDependencies: parsed.devDependencies ?? null,
    optionalDependencies: parsed.optionalDependencies ?? null,
    packageManager: parsed.packageManager ?? null
  })
}

function expandInputPaths(rootDir, patterns) {
  const resolved = new Set()
  for (const pattern of patterns) {
    if (pattern.endsWith('*')) {
      const prefixPosix = pattern.slice(0, -1)
      const parentRel = path.posix.dirname(prefixPosix)
      const namePrefix = path.posix.basename(prefixPosix)
      const parentAbs = path.join(rootDir, parentRel)
      if (!fs.existsSync(parentAbs)) {
        resolved.add(pattern)
        continue
      }
      const matches = fs
        .readdirSync(parentAbs, { withFileTypes: true })
        .filter((entry) => entry.name.startsWith(namePrefix))
        .map((entry) => path.posix.join(parentRel, entry.name))
        .sort((a, b) => a.localeCompare(b))
      if (matches.length === 0) {
        resolved.add(pattern)
      } else {
        for (const match of matches) resolved.add(match)
      }
    } else {
      resolved.add(pattern)
    }
  }
  return [...resolved].sort((a, b) => a.localeCompare(b))
}

function hashFileContent(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function collectFiles(rootDir, relPosix, hasher, excludeRules) {
  const absPath = path.join(rootDir, relPosix)
  if (!fs.existsSync(absPath)) {
    hasher.update(`missing:${relPosix}\n`)
    return
  }
  const stat = fs.lstatSync(absPath)
  if (stat.isSymbolicLink()) {
    throw new Error(`Unsupported symlink in cache inputs: ${relPosix}`)
  }
  if (stat.isFile()) {
    if (isIgnoredInputPath(relPosix) || isExcludedUnitPath(relPosix, false, excludeRules)) return
    hasher.update(`file:${relPosix}:${hashFileContent(absPath)}\n`)
    return
  }
  if (!stat.isDirectory()) return
  if (isExcludedUnitPath(relPosix, true, excludeRules)) return

  const entries = fs.readdirSync(absPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const childRel = path.posix.join(relPosix, entry.name)
    if (entry.isDirectory()) {
      if (isIgnoredInputPath(`${childRel}/_`) || isExcludedUnitPath(childRel, true, excludeRules)) continue
      collectFiles(rootDir, childRel, hasher, excludeRules)
    } else if (entry.isFile()) {
      if (isIgnoredInputPath(childRel) || isExcludedUnitPath(childRel, false, excludeRules)) continue
      hasher.update(`file:${childRel}:${hashFileContent(path.join(rootDir, childRel))}\n`)
    } else if (entry.isSymbolicLink()) {
      throw new Error(`Unsupported symlink in cache inputs: ${childRel}`)
    }
  }
}

function computeUnitCacheKey(unitName, { rootDir, env = process.env }) {
  const unit = BUNDLE_UNITS.find((candidate) => candidate.name === unitName)
  if (!unit) throw new Error(`Unknown bundle unit: ${unitName}`)

  const hasher = createHash('sha256')
  hasher.update(`schema:${BUNDLE_CACHE_VERSION}\nunit:${unit.name}\n`)

  const pkgPath = path.join(rootDir, 'package.json')
  if (fs.existsSync(pkgPath)) {
    hasher.update(`pkg:${normalizePackageManifest(fs.readFileSync(pkgPath, 'utf8'))}\n`)
  } else {
    hasher.update('missing:package.json\n')
  }

  const excludeRules = unit.excludeInputPaths ?? []
  for (const relPosix of expandInputPaths(rootDir, unit.inputPaths)) {
    collectFiles(rootDir, relPosix, hasher, excludeRules)
  }

  for (const key of [...unit.envKeys].sort((a, b) => a.localeCompare(b))) {
    const valueDigest = createHash('sha256')
      .update(String(env[key] ?? ''))
      .digest('hex')
    hasher.update(`env:${key}=${valueDigest}\n`)
  }

  return hasher.digest('hex')
}

function computeAllUnitCacheKeys({ rootDir, env = process.env }) {
  return Object.fromEntries(BUNDLE_UNITS.map((unit) => [unit.name, computeUnitCacheKey(unit.name, { rootDir, env })]))
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '-'
  return `${(ms / 1000).toFixed(2)}s`
}

function formatTimingSummary({ unitRows, agentRuntimesMs, metadataMs, mergeMs, totalMs }) {
  const lines = ['## JS bundle build summary', '', '| Unit | Status | Key | Duration |', '| --- | --- | --- | --- |']
  for (const row of unitRows) {
    lines.push(`| ${row.name} | ${row.status} | \`${row.key.slice(0, 12)}\` | ${formatDuration(row.durationMs)} |`)
  }
  if (typeof agentRuntimesMs === 'number') {
    lines.push(`| agent-runtimes | built | - | ${formatDuration(agentRuntimesMs)} |`)
  }
  if (typeof mergeMs === 'number') {
    lines.push(`| stage-merge | merged | - | ${formatDuration(mergeMs)} |`)
  }
  if (typeof metadataMs === 'number') {
    lines.push(`| release-metadata | written | - | ${formatDuration(metadataMs)} |`)
  }
  lines.push(`| **Total** | - | - | **${formatDuration(totalMs)}** |`, '')
  return lines.join('\n')
}

module.exports = {
  BUNDLE_CACHE_VERSION,
  BUNDLE_UNITS,
  computeUnitCacheKey,
  computeAllUnitCacheKeys,
  normalizePackageManifest,
  isIgnoredInputPath,
  formatTimingSummary
}
