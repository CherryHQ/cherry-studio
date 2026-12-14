import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'

import type { Plugin } from 'vite'
import { afterEach, describe, expect, it } from 'vitest'

import electronViteConfig from '../../electron.vite.config'
import { listLocalAgentAvatarSourceFiles } from '../../src/main/services/remoteAccess/localAgentAvatarAssets'
import { mergeStagedUnits, verifyBundle, writeBundle } from '../release/js-bundle'
import { BUNDLE_UNITS, computeAllUnitCacheKeys } from '../release/js-bundle-cache'
import { readReleaseMetadata, renderReleaseMetadataScript, writeReleaseMetadata } from '../release/release-metadata'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeFixtureFile(root: string, relativePath: string, content: string) {
  const fullPath = path.join(root, relativePath)
  mkdirSync(path.dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, content, 'utf8')
}

function bundle() {
  const root = mkdtempSync(path.join(tmpdir(), 'release-bundle-'))
  roots.push(root)
  const directory = path.join(root, 'out')
  for (const name of ['main', 'preload', 'renderer', 'utility-process', 'sandbox-plugin']) {
    mkdirSync(path.join(directory, name), { recursive: true })
    if (name === 'sandbox-plugin') {
      writeFileSync(path.join(directory, name, 'extHostSupervisor.mjs'), "export * from './protocol-chunk.mjs'\n")
      writeFileSync(path.join(directory, name, 'pluginWorkerBootstrap.mjs'), "export * from './protocol-chunk.mjs'\n")
      writeFileSync(path.join(directory, name, 'protocol-chunk.mjs'), 'export const ok = true\n')
    } else {
      writeFileSync(path.join(directory, name, 'entry.js'), `module.exports = '${name}'`)
    }
  }
  const options = {
    directory,
    manifestPath: path.join(root, 'manifest.json'),
    sourceSha: 'a'.repeat(40),
    version: '2.2.1'
  }
  writeBundle(options)
  return options
}

function createBundleRepoFixture(version = '2.2.6') {
  const root = mkdtempSync(path.join(tmpdir(), 'release-cache-repo-'))
  roots.push(root)
  writeFixtureFile(
    root,
    'package.json',
    JSON.stringify({
      name: 'CherryStudio',
      version,
      dependencies: { react: '19.0.0' },
      devDependencies: { vite: '8.4.1' },
      optionalDependencies: {},
      packageManager: 'pnpm@12.6.0'
    })
  )
  writeFixtureFile(
    root,
    'electron-builder.yml',
    [
      'releaseInfo:',
      '  releaseNotes: |',
      '    <!--LANG:en-->',
      '    English release notes',
      '    <!--LANG:zh-CN-->',
      '    中文发布说明',
      '    <!--LANG:END-->',
      ''
    ].join('\n')
  )
  writeFixtureFile(
    root,
    'resources/cherry-studio/release-history.json',
    JSON.stringify(
      [
        {
          version,
          releaseNotes: '<!--LANG:en-->English release notes<!--LANG:zh-CN-->中文发布说明<!--LANG:END-->'
        }
      ],
      null,
      2
    )
  )
  writeFixtureFile(root, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n')
  writeFixtureFile(root, 'pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
  writeFixtureFile(root, '.node-version', '24.21.0\n')
  writeFixtureFile(root, 'electron.vite.config.ts', 'export default {}\n')
  writeFixtureFile(root, 'electron.vite.entries.config.ts', 'export default {}\n')
  writeFixtureFile(root, 'electron.vite.pi.config.ts', 'export default {}\n')
  writeFixtureFile(root, 'electron.vite.sandboxPlugin.config.ts', 'export default {}\n')
  writeFixtureFile(root, 'vite.ui-icons.config.ts', 'export default {}\n')
  writeFixtureFile(root, 'tsconfig.json', '{}\n')
  writeFixtureFile(root, 'tsconfig.node.json', '{}\n')
  writeFixtureFile(root, 'tsconfig.web.json', '{}\n')
  writeFixtureFile(root, 'src/main/main.ts', 'export const main = 1\n')
  writeFixtureFile(root, 'src/main/features/fileProcessing/index.ts', 'export const fp = 1\n')
  writeFixtureFile(root, 'src/main/features/knowledge/index.ts', 'export const k = 1\n')
  writeFixtureFile(root, 'src/main/features/browser/index.ts', 'export const b = 1\n')
  writeFixtureFile(root, 'src/main/ai/localModel/index.ts', 'export const lm = 1\n')
  writeFixtureFile(root, 'src/main/ai/localModel/runtime/utilityEntries/asr.ts', 'export const asr = 1\n')
  writeFixtureFile(root, 'src/preload/preload.ts', 'export const preload = 1\n')
  writeFixtureFile(root, 'src/renderer/App.tsx', 'export const App = () => null\n')
  writeFixtureFile(root, 'src/renderer/windows/main/index.html', '<html></html>\n')
  writeFixtureFile(root, 'src/renderer/windows/screenshot/index.html', '<html></html>\n')
  writeFixtureFile(root, 'src/shared/types.ts', 'export type Id = string\n')
  writeFixtureFile(root, 'packages/ui/package.json', '{"name":"@cherrystudio/ui"}\n')
  writeFixtureFile(root, 'packages/ui/src/index.ts', 'export const ui = 1\n')
  writeFixtureFile(root, 'packages/ui/src/components/icons/types.ts', 'export type T = 1\n')
  writeFixtureFile(root, 'packages/ui/src/components/icons/models/meta-catalog.ts', 'export const M = {}\n')
  writeFixtureFile(root, 'packages/ui/src/components/icons/models/openai/light.tsx', 'export const L = () => null\n')
  writeFixtureFile(root, 'packages/ui/src/components/icons/providers/index.ts', 'export const P = 1\n')
  writeFixtureFile(root, 'packages/ui/src/components/icons/providers/catalog.ts', 'export const C = {}\n')
  writeFixtureFile(root, 'packages/agent-runtime/src/index.ts', 'export const runtime = 1\n')
  writeFixtureFile(
    root,
    'packages/agent-runtime-pi-acp/package.json',
    '{"name":"@cherrystudio/agent-runtime-pi-acp"}\n'
  )
  return root
}

describe('release JS bundle integrity', () => {
  it('verifies a complete bundle after copying it to a packaging workspace', () => {
    const options = bundle()
    const copied = path.join(path.dirname(options.directory), 'packaging-out')
    cpSync(options.directory, copied, { recursive: true })
    expect(() => verifyBundle({ ...options, directory: copied })).not.toThrow()
  })

  it.each(['sourceSha', 'version'])('rejects a different %s', (field) => {
    const options = bundle()
    expect(() => verifyBundle({ ...options, [field]: 'different' })).toThrow('mismatch')
  })

  it('rejects changed bytes even when the file size is unchanged', () => {
    const options = bundle()
    writeFileSync(path.join(options.directory, 'main/entry.js'), "module.exports = 'fake'")
    expect(() => verifyBundle(options)).toThrow('checksum mismatch')
  })

  it('rejects leftover output and missing utility-process entries', () => {
    const options = bundle()
    writeFileSync(path.join(options.directory, 'main/stale.js'), 'stale')
    expect(() => verifyBundle(options)).toThrow('file mismatch')
    rmSync(path.join(options.directory, 'utility-process'), { recursive: true })
    expect(() => verifyBundle(options)).toThrow('Missing bundle output: utility-process')
  })

  it('rejects symlinks instead of hashing files outside the bundle', () => {
    const options = bundle()
    symlinkSync(options.manifestPath, path.join(options.directory, 'main/link.js'))
    expect(() => verifyBundle(options)).toThrow('Unsupported bundle entry')
  })
})

describe('release metadata script', () => {
  it('reads, validates, escapes, and writes runtime metadata without bundler defines', () => {
    const root = createBundleRepoFixture('2.2.6')
    writeFixtureFile(
      root,
      'electron-builder.yml',
      [
        'releaseInfo:',
        '  releaseNotes: |',
        '    <!--LANG:en-->',
        '    Safe </script> note',
        '    <!--LANG:zh-CN-->',
        '    安全说明',
        '    <!--LANG:END-->',
        ''
      ].join('\n')
    )
    writeFixtureFile(
      root,
      'resources/cherry-studio/release-history.json',
      JSON.stringify([
        { version: '2.2.6', releaseNotes: '<!--LANG:en-->Safe </script> note<!--LANG:zh-CN-->安全说明<!--LANG:END-->' }
      ])
    )

    const metadata = readReleaseMetadata(root)
    expect(metadata.version).toBe('2.2.6')
    const rendered = renderReleaseMetadataScript(metadata)
    expect(rendered).not.toContain('</script>')
    expect(rendered).toContain('\\u003c/script>')
    expect(rendered).toContain('__APP_UI_ICONS_BASE_URL__')

    const outFile = path.join(root, 'out/renderer/release-metadata.js')
    writeReleaseMetadata(root, outFile)
    const sandbox: Record<string, unknown> = {
      document: { currentScript: { src: 'file:///app/out/renderer/release-metadata.js' } },
      URL
    }
    runInNewContext(readFileSync(outFile, 'utf8'), sandbox)
    expect(sandbox.__APP_RELEASE_VERSION__).toBe('2.2.6')
    expect(sandbox.__APP_RELEASE_NOTES__).toContain('</script>')
    expect(sandbox.__APP_RELEASE_HISTORY__).toEqual(metadata.releaseHistory)
    expect(sandbox.__APP_UI_ICONS_BASE_URL__).toBe('file:///app/out/ui-icons/')
  })

  it('rejects stable releases missing from release-history.json', () => {
    const root = createBundleRepoFixture('2.2.7')
    writeFixtureFile(
      root,
      'resources/cherry-studio/release-history.json',
      JSON.stringify([{ version: '2.2.6', releaseNotes: '<!--LANG:en-->A<!--LANG:zh-CN-->中<!--LANG:END-->' }])
    )
    expect(() => readReleaseMetadata(root)).toThrow('release-history.json must contain current stable version 2.2.7')
  })
})

describe('remote avatar bundle inputs', () => {
  it('registers the avatar generator SVGs as watched build inputs', async () => {
    const { main } = electronViteConfig as { main: { plugins: Plugin[] } }
    const plugin = main.plugins.find(({ name }) => name === 'cherry-remote-agent-avatars')
    const buildStart = plugin?.buildStart
    if (typeof buildStart !== 'function') throw new Error('Remote avatar SVGs need to be watched from buildStart')

    const watched = new Set<string>()
    const context = { addWatchFile: (file: string) => watched.add(file) }
    await buildStart.call(
      context as unknown as ThisParameterType<typeof buildStart>,
      {} as Parameters<typeof buildStart>[0]
    )
    const iconsDir = path.resolve('packages/ui/icons')
    expect(watched).toEqual(new Set(listLocalAgentAvatarSourceFiles(iconsDir)))
    expect(watched).toContain(path.join(iconsDir, 'general', 'claude-code.svg'))
    expect(watched).toContain(path.join(iconsDir, 'providers', 'light', 'minimax.svg'))
    expect(watched).toContain(path.join(iconsDir, 'providers', 'dark', 'minimax.svg'))
  })

  it.each(['packages/ui/icons/general/claude-code.svg', 'packages/ui/icons/providers/dark/minimax.svg'])(
    'invalidates the main bundle when avatar artwork changes in %s',
    (sourceFile) => {
      const root = createBundleRepoFixture()
      const options = { rootDir: root, env: {} }
      writeFixtureFile(root, sourceFile, '<svg viewBox="0 0 24 24"/>')
      const before = computeAllUnitCacheKeys(options)

      writeFixtureFile(root, sourceFile, '<svg viewBox="0 0 48 48"/>')
      const after = computeAllUnitCacheKeys(options)
      expect(after.main).not.toBe(before.main)
      expect(after['utility-process']).toBe(before['utility-process'])
      expect(after['ui-icons']).toBe(before['ui-icons'])
    }
  )
})

describe('unit cache key isolation', () => {
  it('keeps all unit keys invariant on version bumps, releaseNotes edits, SENTRY_AUTH_TOKEN, tests, and docs', () => {
    const root = createBundleRepoFixture('2.2.6')
    const baseEnv = {
      MAIN_VITE_CHERRYAI_CLIENT_SECRET: 'main-sec',
      RENDERER_VITE_AIHUBMIX_SECRET: 'renderer-sec',
      SENTRY_SOURCE_MAP_UPLOAD: 'true',
      SENTRY_AUTH_TOKEN: 'token-1',
      SENTRY_ORG: 'cherry',
      SENTRY_PROJECT: 'desktop'
    }
    const baseKeys = computeAllUnitCacheKeys({ rootDir: root, env: baseEnv })
    expect(Object.keys(baseKeys)).toHaveLength(BUNDLE_UNITS.length)

    writeFixtureFile(
      root,
      'package.json',
      JSON.stringify({
        name: 'CherryStudio',
        version: '2.2.7',
        dependencies: { react: '19.0.0' },
        devDependencies: { vite: '8.4.1' },
        optionalDependencies: {},
        packageManager: 'pnpm@12.6.0'
      })
    )
    writeFixtureFile(
      root,
      'electron-builder.yml',
      'releaseInfo:\n  releaseNotes: |\n    <!--LANG:en-->New<!--LANG:zh-CN-->新<!--LANG:END-->\n'
    )
    writeFixtureFile(
      root,
      'resources/cherry-studio/release-history.json',
      JSON.stringify([{ version: '2.2.7', releaseNotes: '<!--LANG:en-->New<!--LANG:zh-CN-->新<!--LANG:END-->' }])
    )
    writeFixtureFile(root, 'src/renderer/__tests__/App.test.tsx', 'test("x", () => {})\n')
    writeFixtureFile(root, 'src/main/README.md', '# docs\n')
    expect(computeAllUnitCacheKeys({ rootDir: root, env: { ...baseEnv, SENTRY_AUTH_TOKEN: 'token-2' } })).toEqual(
      baseKeys
    )
  })

  it.each([
    ['quickAssistant', 'renderer-main'],
    ['selection/action', 'renderer-main'],
    ['selection/agent', 'renderer-main'],
    ['selection/capsule', 'renderer-aux'],
    ['selection/toolbar', 'renderer-aux']
  ] as const)('assigns changes in %s exclusively to the %s cache', (window, owner) => {
    const root = createBundleRepoFixture()
    const before = computeAllUnitCacheKeys({ rootDir: root })
    writeFixtureFile(root, `src/renderer/windows/${window}/index.html`, '<html><body>Updated</body></html>\n')
    const after = computeAllUnitCacheKeys({ rootDir: root })

    expect(Object.keys(before).filter((name) => before[name] !== after[name])).toEqual([owner])
  })

  it('isolates main, renderer-main, renderer-aux, ui-icons, env, and lockfile changes', () => {
    const root = createBundleRepoFixture('2.2.6')
    const baseEnv = {
      MAIN_VITE_CHERRYAI_CLIENT_SECRET: 'main-1',
      RENDERER_VITE_AIHUBMIX_SECRET: 'rend-1',
      SENTRY_SOURCE_MAP_UPLOAD: 'true',
      SENTRY_ORG: 'cherry',
      SENTRY_PROJECT: 'desktop'
    }
    const baseKeys = computeAllUnitCacheKeys({ rootDir: root, env: baseEnv })

    // 1. Edit src/main/features/knowledge/* -> only main & utility-process change
    writeFixtureFile(root, 'src/main/features/knowledge/index.ts', 'export const k = 2\n')
    const afterKnowledge = computeAllUnitCacheKeys({ rootDir: root, env: baseEnv })
    expect(afterKnowledge.main).not.toBe(baseKeys.main)
    expect(afterKnowledge['utility-process']).not.toBe(baseKeys['utility-process'])
    expect(afterKnowledge['renderer-main']).toBe(baseKeys['renderer-main'])
    expect(afterKnowledge['renderer-aux']).toBe(baseKeys['renderer-aux'])
    expect(afterKnowledge['ui-icons']).toBe(baseKeys['ui-icons'])
    expect(afterKnowledge.preload).toBe(baseKeys.preload)
    expect(afterKnowledge['pi-acp']).toBe(baseKeys['pi-acp'])

    // 2. Edit src/renderer/windows/main/* -> only renderer-main changes
    writeFixtureFile(root, 'src/renderer/windows/main/index.html', '<html><body>main</body></html>\n')
    const afterRendMain = computeAllUnitCacheKeys({ rootDir: root, env: baseEnv })
    expect(afterRendMain['renderer-main']).not.toBe(afterKnowledge['renderer-main'])
    expect(afterRendMain['renderer-aux']).toBe(afterKnowledge['renderer-aux'])
    expect(afterRendMain['ui-icons']).toBe(afterKnowledge['ui-icons'])
    expect(afterRendMain.main).toBe(afterKnowledge.main)

    // 3. Edit src/renderer/windows/screenshot/* -> only renderer-aux changes
    writeFixtureFile(root, 'src/renderer/windows/screenshot/index.html', '<html><body>shot</body></html>\n')
    const afterRendAux = computeAllUnitCacheKeys({ rootDir: root, env: baseEnv })
    expect(afterRendAux['renderer-aux']).not.toBe(afterRendMain['renderer-aux'])
    expect(afterRendAux['renderer-main']).toBe(afterRendMain['renderer-main'])
    expect(afterRendAux['ui-icons']).toBe(afterRendMain['ui-icons'])

    // 4. Edit model icon -> only ui-icons changes
    writeFixtureFile(root, 'packages/ui/src/components/icons/models/openai/light.tsx', 'export const L = () => 1\n')
    const afterIcon = computeAllUnitCacheKeys({ rootDir: root, env: baseEnv })
    expect(afterIcon['ui-icons']).not.toBe(afterRendAux['ui-icons'])
    expect(afterIcon['renderer-main']).toBe(afterRendAux['renderer-main'])
    expect(afterIcon['renderer-aux']).toBe(afterRendAux['renderer-aux'])

    // 5. Change MAIN_VITE_* -> only main changes
    const afterMainEnv = computeAllUnitCacheKeys({
      rootDir: root,
      env: { ...baseEnv, MAIN_VITE_CHERRYAI_CLIENT_SECRET: 'main-2' }
    })
    expect(afterMainEnv.main).not.toBe(afterIcon.main)
    expect(afterMainEnv.preload).toBe(afterIcon.preload)
    expect(afterMainEnv['renderer-main']).toBe(afterIcon['renderer-main'])

    // 6. Change RENDERER_VITE_* -> only renderer-main and renderer-aux change
    const afterRendEnv = computeAllUnitCacheKeys({
      rootDir: root,
      env: { ...baseEnv, RENDERER_VITE_AIHUBMIX_SECRET: 'rend-2' }
    })
    expect(afterRendEnv['renderer-main']).not.toBe(afterIcon['renderer-main'])
    expect(afterRendEnv['renderer-aux']).not.toBe(afterIcon['renderer-aux'])
    expect(afterRendEnv['ui-icons']).toBe(afterIcon['ui-icons'])
    expect(afterRendEnv.main).toBe(afterIcon.main)

    // 7. Change pnpm-lock.yaml -> all 7 units invalidate
    writeFixtureFile(root, 'pnpm-lock.yaml', 'lockfileVersion: 9.1\n')
    const afterLock = computeAllUnitCacheKeys({ rootDir: root, env: baseEnv })
    for (const unit of Object.keys(afterIcon)) {
      expect(afterLock[unit]).not.toBe(afterIcon[unit])
    }
  })
})

describe('mergeStagedUnits', () => {
  it('merges disjoint and byte-identical shared files and rejects conflicting duplicates', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'merge-staged-'))
    roots.push(root)
    const dirA = path.join(root, 'a')
    const dirB = path.join(root, 'b')
    const target = path.join(root, 'out')

    writeFixtureFile(dirA, 'a.js', 'console.log("a")')
    writeFixtureFile(dirA, 'assets/shared.js', 'same')
    writeFixtureFile(dirB, 'b.js', 'console.log("b")')
    writeFixtureFile(dirB, 'assets/shared.js', 'same')

    mergeStagedUnits(
      [
        { name: 'a', workDir: dirA },
        { name: 'b', workDir: dirB }
      ],
      target
    )
    expect(readFileSync(path.join(target, 'a.js'), 'utf8')).toBe('console.log("a")')
    expect(readFileSync(path.join(target, 'b.js'), 'utf8')).toBe('console.log("b")')
    expect(readFileSync(path.join(target, 'assets/shared.js'), 'utf8')).toBe('same')

    writeFixtureFile(dirB, 'assets/shared.js', 'different')
    expect(() =>
      mergeStagedUnits(
        [
          { name: 'a', workDir: dirA },
          { name: 'b', workDir: dirB }
        ],
        target
      )
    ).toThrow('Conflicting staged output file')
  })
})

describe('ui-icons standalone bundle', () => {
  it('builds out/ui-icons without bundling React and loads icons via host runtime', async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), 'ui-icons-smoke-'))
    roots.push(outDir)

    execFileSync('pnpm', ['run', 'build:ui-icons'], {
      env: { ...process.env, NODE_ENV: 'production', CHERRY_BUILD_OUT_DIR: outDir },
      stdio: 'pipe',
      shell: process.platform === 'win32'
    })

    expect(existsSync(path.join(outDir, 'model-loaders.mjs'))).toBe(true)
    expect(existsSync(path.join(outDir, 'provider-loaders.mjs'))).toBe(true)
    expect(existsSync(path.join(outDir, 'provider-catalog.mjs'))).toBe(true)

    const host = globalThis as { __CHERRY_UI_ICONS_RUNTIME__?: unknown }
    const previous = host.__CHERRY_UI_ICONS_RUNTIME__
    host.__CHERRY_UI_ICONS_RUNTIME__ = {
      Fragment: Symbol.for('react.fragment'),
      useId: () => ':r0:',
      jsx: (type: unknown, props: unknown) => ({ type, props }),
      jsxs: (type: unknown, props: unknown) => ({ type, props }),
      Avatar: () => null,
      AvatarFallback: () => null,
      cn: (...args: Array<string | undefined | false>) => args.filter(Boolean).join(' ')
    }

    try {
      const loaders = (await import(pathToFileURL(path.join(outDir, 'model-loaders.mjs')).href)) as {
        MODEL_ICON_LOADERS: Record<string, () => Promise<{ Avatar: unknown; colorPrimary: string }>>
      }
      const icon = await loaders.MODEL_ICON_LOADERS.openai()
      expect(typeof icon).toBe('function')
      expect(typeof icon.Avatar).toBe('function')
      expect(icon.colorPrimary).toBe('#000000')
    } finally {
      if (previous === undefined) delete host.__CHERRY_UI_ICONS_RUNTIME__
      else host.__CHERRY_UI_ICONS_RUNTIME__ = previous
    }
  }, 120_000)
})

describe('js-bundle cache orchestration', () => {
  const jsBundleScript = path.resolve('scripts/release/js-bundle.js')

  function setupMockCacheHelper(root: string) {
    const storePath = path.join(root, '.mock-cos-store.json')
    const helperPath = path.join(root, '.mock-cos-helper.js')
    writeFileSync(storePath, '{}', 'utf8')
    writeFileSync(
      helperPath,
      `
const fs = require('node:fs')
const path = require('node:path')
const storePath = ${JSON.stringify(storePath)}
const [cmd, unit, key, dir, ...rest] = process.argv.slice(2)
const objectPath = storePath + '-' + unit + '-' + key
const excludes = new Set()
for (let i = 0; i < rest.length; i += 2) {
  if (rest[i] === '--exclude') excludes.add(rest[i + 1])
}
function walk(base, rel = '') {
  const out = {}
  for (const entry of fs.readdirSync(path.join(base, rel), { withFileTypes: true })) {
    const nextRel = rel ? path.posix.join(rel, entry.name) : entry.name
    if (entry.isDirectory()) Object.assign(out, walk(base, nextRel))
    else if (entry.isFile() && !excludes.has(nextRel)) {
      out[nextRel] = fs.readFileSync(path.join(base, nextRel), 'utf8')
    }
  }
  return out
}
if (cmd === 'cache-restore') {
  const hit = fs.existsSync(objectPath)
    ? JSON.parse(fs.readFileSync(objectPath, 'utf8'))
    : JSON.parse(fs.readFileSync(storePath, 'utf8'))[unit + ':' + key]
  if (!hit) {
    process.stdout.write('miss\\n')
  } else {
    fs.rmSync(dir, { recursive: true, force: true })
    for (const [rel, content] of Object.entries(hit)) {
      const target = path.join(dir, rel)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, content, 'utf8')
    }
    process.stdout.write('hit\\n')
  }
} else if (cmd === 'cache-save') {
  fs.writeFileSync(objectPath, JSON.stringify(walk(dir)))
}
`,
      'utf8'
    )
    return { storePath, helperPath }
  }

  function initGitRepo(root: string) {
    execFileSync('git', ['init'], { cwd: root, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'pipe' })
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'pipe' })
  }

  it('skips build commands on full 7-unit cache hit, merges staged dirs, and regenerates metadata', () => {
    const root = createBundleRepoFixture('2.2.6')
    initGitRepo(root)
    const { storePath, helperPath } = setupMockCacheHelper(root)
    const keys = computeAllUnitCacheKeys({ rootDir: root, env: {} })

    const seededStore: Record<string, Record<string, string>> = {}
    for (const unit of BUNDLE_UNITS) {
      seededStore[`${unit.name}:${keys[unit.name]}`] =
        unit.name === 'sandbox-plugin'
          ? {
              'extHostSupervisor.mjs': 'cached-supervisor',
              'pluginWorkerBootstrap.mjs': 'cached-worker',
              'protocol-chunk.mjs': 'cached-shared-chunk'
            }
          : { [`${unit.name}.js`]: `cached-${unit.name}` }
    }
    writeFileSync(storePath, JSON.stringify(seededStore))

    const ghOutput = path.join(root, 'gh-output.txt')
    const stateFile = path.join(root, 'cache-state.json')
    const stageDir = path.join(root, '.stage')
    const env = {
      ...process.env,
      CHERRY_PYTHON: process.execPath,
      CHERRY_BUNDLE_CACHE_HELPER: helperPath,
      CHERRY_BUNDLE_CACHE_STATE: stateFile,
      CHERRY_BUNDLE_STAGE_DIR: stageDir,
      TENCENT_CLOUD_SECRET_ID: 'id',
      TENCENT_CLOUD_SECRET_KEY: 'key',
      GITHUB_OUTPUT: ghOutput
    }

    execFileSync(process.execPath, [jsBundleScript, 'restore-cache'], { cwd: root, env, stdio: 'pipe' })
    expect(readFileSync(ghOutput, 'utf8')).toContain('all-hit=true')
    expect(readFileSync(ghOutput, 'utf8')).toContain('needs-agent-runtimes=false')

    writeFixtureFile(
      root,
      'package.json',
      JSON.stringify({
        name: 'CherryStudio',
        version: '2.2.7',
        dependencies: { react: '19.0.0' },
        devDependencies: { vite: '8.4.1' },
        optionalDependencies: {},
        packageManager: 'pnpm@12.6.0'
      })
    )
    writeFixtureFile(
      root,
      'resources/cherry-studio/release-history.json',
      JSON.stringify([{ version: '2.2.7', releaseNotes: '<!--LANG:en-->v227<!--LANG:zh-CN-->227<!--LANG:END-->' }])
    )
    execFileSync('git', ['add', 'package.json', 'resources/cherry-studio/release-history.json'], {
      cwd: root,
      stdio: 'pipe'
    })
    execFileSync('git', ['commit', '-m', 'bump'], { cwd: root, stdio: 'pipe' })

    execFileSync(process.execPath, [jsBundleScript, 'build'], { cwd: root, env, stdio: 'pipe' })
    expect(readFileSync(path.join(root, 'out/renderer/renderer-main.js'), 'utf8')).toBe('cached-renderer-main')
    expect(readFileSync(path.join(root, 'out/renderer/renderer-aux.js'), 'utf8')).toBe('cached-renderer-aux')
    expect(readFileSync(path.join(root, 'out/ui-icons/ui-icons.js'), 'utf8')).toBe('cached-ui-icons')
    expect(readFileSync(path.join(root, 'out/sandbox-plugin/extHostSupervisor.mjs'), 'utf8')).toBe('cached-supervisor')
    expect(readFileSync(path.join(root, 'out/sandbox-plugin/pluginWorkerBootstrap.mjs'), 'utf8')).toBe('cached-worker')
    expect(readFileSync(path.join(root, 'out/sandbox-plugin/protocol-chunk.mjs'), 'utf8')).toBe('cached-shared-chunk')
    expect(readFileSync(path.join(root, 'out/renderer/release-metadata.js'), 'utf8')).toContain('"2.2.7"')
    execFileSync(process.execPath, [jsBundleScript, 'verify'], { cwd: root, env, stdio: 'pipe' })
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture executes a POSIX bin shim for pnpm.
  it.skipIf(process.platform === 'win32')(
    'rebuilds and saves only missed units on partial hit and respects CHERRY_REBUILD_BUNDLE=true',
    () => {
      const root = createBundleRepoFixture('2.2.6')
      initGitRepo(root)
      const { storePath, helperPath } = setupMockCacheHelper(root)

      const fakeBin = path.join(root, '.fake-bin')
      const invocationsPath = path.join(root, '.pnpm-invocations.ndjson')
      writeFileSync(invocationsPath, '', 'utf8')
      writeFixtureFile(
        root,
        '.fake-bin/pnpm',
        `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
let unit = null
let outDir = null
if (args.includes('build:agent-runtimes')) {
  unit = 'agent-runtimes'
} else if (args.includes('build:ui-icons')) {
  unit = 'ui-icons'
  outDir = process.env.CHERRY_BUILD_OUT_DIR
} else if (args.includes('electron.vite.entries.config.ts')) {
  unit = 'utility-process'
  outDir = path.join(process.cwd(), 'out/utility-process')
} else if (args.includes('build:pi-acp')) {
  unit = 'pi-acp'
  outDir = path.join(process.cwd(), 'out/pi-acp')
} else if (args.includes('build:sandbox-plugin')) {
  unit = 'sandbox-plugin'
  outDir = path.join(process.cwd(), 'out/sandbox-plugin')
} else if (process.env.CHERRY_BUILD_TARGETS === 'renderer') {
  unit = 'renderer-' + process.env.CHERRY_RENDERER_GROUP
  outDir = process.env.CHERRY_BUILD_OUT_DIR
} else if (process.env.CHERRY_BUILD_TARGETS === 'main' || process.env.CHERRY_BUILD_TARGETS === 'preload') {
  unit = process.env.CHERRY_BUILD_TARGETS
  outDir = path.join(process.cwd(), 'out', unit)
}
fs.appendFileSync(${JSON.stringify(invocationsPath)}, JSON.stringify({ args, unit }) + '\\n')
if (outDir) {
  fs.mkdirSync(outDir, { recursive: true })
  if (unit === 'sandbox-plugin') {
    fs.writeFileSync(path.join(outDir, 'extHostSupervisor.mjs'), 'built-supervisor')
    fs.writeFileSync(path.join(outDir, 'pluginWorkerBootstrap.mjs'), 'built-worker')
    fs.writeFileSync(path.join(outDir, 'protocol-chunk.mjs'), 'built-shared-chunk')
  } else {
    fs.writeFileSync(path.join(outDir, unit + '.js'), 'built-' + unit)
  }
}
`
      )
      const readInvocations = () =>
        readFileSync(invocationsPath, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { args: string[]; unit: string })
      chmodSync(path.join(fakeBin, 'pnpm'), 0o755)

      const keys = computeAllUnitCacheKeys({ rootDir: root, env: {} })
      // Seed all except `main` and `preload`
      const seededStore: Record<string, Record<string, string>> = {}
      for (const unit of BUNDLE_UNITS) {
        if (unit.name === 'main' || unit.name === 'preload') continue
        seededStore[`${unit.name}:${keys[unit.name]}`] =
          unit.name === 'sandbox-plugin'
            ? {
                'extHostSupervisor.mjs': 'cached-supervisor',
                'pluginWorkerBootstrap.mjs': 'cached-worker',
                'protocol-chunk.mjs': 'cached-shared-chunk'
              }
            : { [`${unit.name}.js`]: `cached-${unit.name}` }
      }
      writeFileSync(storePath, JSON.stringify(seededStore))

      const ghOutput = path.join(root, 'gh-output.txt')
      const stateFile = path.join(root, 'cache-state.json')
      const stageDir = path.join(root, '.stage')
      const env = {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        CHERRY_PYTHON: process.execPath,
        CHERRY_BUNDLE_CACHE_HELPER: helperPath,
        CHERRY_BUNDLE_CACHE_STATE: stateFile,
        CHERRY_BUNDLE_STAGE_DIR: stageDir,
        TENCENT_CLOUD_SECRET_ID: 'id',
        TENCENT_CLOUD_SECRET_KEY: 'key',
        GITHUB_OUTPUT: ghOutput
      }

      execFileSync(process.execPath, [jsBundleScript, 'restore-cache'], { cwd: root, env, stdio: 'pipe' })
      expect(readFileSync(ghOutput, 'utf8')).toContain('all-hit=false')
      expect(readFileSync(ghOutput, 'utf8')).toContain('missing-units=main,preload')

      execFileSync(process.execPath, [jsBundleScript, 'build'], { cwd: root, env, stdio: 'pipe' })
      const invocations = readInvocations()
      expect(invocations.map((item) => item.unit).sort()).toEqual(['agent-runtimes', 'main', 'preload'])
      expect(readFileSync(path.join(root, 'out/renderer/renderer-main.js'), 'utf8')).toBe('cached-renderer-main')
      expect(readFileSync(path.join(root, 'out/main/main.js'), 'utf8')).toBe('built-main')
      expect(readFileSync(path.join(root, 'out/preload/preload.js'), 'utf8')).toBe('built-preload')
      expect(existsSync(path.join(root, 'out/renderer/release-metadata.js'))).toBe(true)

      execFileSync(process.execPath, [jsBundleScript, 'save-cache'], { cwd: root, env, stdio: 'pipe' })
      expect(JSON.parse(readFileSync(`${storePath}-main-${keys.main}`, 'utf8'))).toEqual({ 'main.js': 'built-main' })
      expect(JSON.parse(readFileSync(`${storePath}-preload-${keys.preload}`, 'utf8'))).toEqual({
        'preload.js': 'built-preload'
      })

      // Force rebuild with CHERRY_REBUILD_BUNDLE=true -> rebuilds all 7 units
      writeFileSync(invocationsPath, '', 'utf8')
      writeFileSync(ghOutput, '')
      execFileSync(process.execPath, [jsBundleScript, 'restore-cache'], {
        cwd: root,
        env: { ...env, CHERRY_REBUILD_BUNDLE: 'true' },
        stdio: 'pipe'
      })
      expect(readFileSync(ghOutput, 'utf8')).toContain('all-hit=false')
      execFileSync(process.execPath, [jsBundleScript, 'build'], { cwd: root, env, stdio: 'pipe' })
      const forcedUnits = readInvocations()
        .map((item) => item.unit)
        .filter((unit) => unit !== 'agent-runtimes')
        .sort()
      expect(forcedUnits).toEqual(BUNDLE_UNITS.map((unit) => unit.name).sort())
      expect(readFileSync(path.join(root, 'out/sandbox-plugin/extHostSupervisor.mjs'), 'utf8')).toBe('built-supervisor')
      expect(readFileSync(path.join(root, 'out/sandbox-plugin/pluginWorkerBootstrap.mjs'), 'utf8')).toBe('built-worker')
      expect(readFileSync(path.join(root, 'out/sandbox-plugin/protocol-chunk.mjs'), 'utf8')).toBe('built-shared-chunk')
    }
  )
})
