import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const binary = join(dirname(require.resolve('oxlint/package.json')), 'bin/oxlint')
const config = fileURLToPath(new URL('../../../.oxlintrc.json', import.meta.url))
const repoRoot = dirname(config)

function lintFixture(
  relativeParent: string,
  filename: string,
  source: string,
  onTestFinished: (fn: () => void) => void
) {
  const fixtureDir = mkdtempSync(join(repoRoot, relativeParent, 'lint-probe-'))
  onTestFinished(() => rmSync(fixtureDir, { recursive: true, force: true }))
  writeFileSync(
    join(fixtureDir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { noResolve: true, types: [] }, files: [filename] })
  )
  const file = join(fixtureDir, filename)
  writeFileSync(file, source)
  const result = spawnSync(process.execPath, [binary, '--config', config, '--format', 'json', file], {
    encoding: 'utf8'
  })
  if (result.error) throw result.error
  return { status: result.status, diagnostics: JSON.parse(result.stdout).diagnostics }
}

describe('main-conventions oxlint plugin', () => {
  it('rejects direct app.getPath and electron.app.getPath in src/main services', ({ onTestFinished }) => {
    const result = lintFixture(
      'src/main/services',
      'probe.ts',
      [
        "import { app } from 'electron'",
        "import electron from 'electron'",
        "import { application } from '@application'",
        "const a = app.getPath('userData')",
        "const b = electron.app.getPath('temp')",
        "const c = application.getPath('app.userdata')",
        'export { a, b, c }'
      ].join('\n'),
      onTestFinished
    )
    expect(result.status).toBe(1)
    expect(result.diagnostics).toMatchObject([
      { code: 'main-conventions(no-direct-app-get-path)', severity: 'error', labels: [{ span: { line: 4 } }] },
      { code: 'main-conventions(no-direct-app-get-path)', severity: 'error', labels: [{ span: { line: 5 } }] }
    ])
  })

  it('ignores non-electron app.getPath and exempts src/main/core/paths and test files', ({ onTestFinished }) => {
    const honoApp = lintFixture(
      'src/main/services',
      'probe.ts',
      "const app = { getPath: (k: string) => k }; export const p = app.getPath('foo');",
      onTestFinished
    )
    expect(honoApp.diagnostics).toEqual([])

    const pathsDir = lintFixture(
      'src/main/core/paths',
      'probe.ts',
      "import { app } from 'electron'; export const p = app.getPath('userData');",
      onTestFinished
    )
    expect(pathsDir.diagnostics).toEqual([])

    const testFile = lintFixture(
      'src/main/services',
      'probe.test.ts',
      "import { app } from 'electron'; export const p = app.getPath('userData');",
      onTestFinished
    )
    expect(testFile.diagnostics).toEqual([])
  })

  it('rejects os.homedir and named homedir in src/main services, while exempting paths', ({ onTestFinished }) => {
    const bad = lintFixture(
      'src/main/services',
      'probe.ts',
      [
        "import os from 'node:os'",
        "import { homedir as hd } from 'os'",
        'export const h1 = os.homedir()',
        'export const h2 = hd()'
      ].join('\n'),
      onTestFinished
    )
    expect(bad.status).toBe(1)
    expect(bad.diagnostics).toMatchObject([
      { code: 'main-conventions(no-direct-homedir)', severity: 'error', labels: [{ span: { line: 3 } }] },
      { code: 'main-conventions(no-direct-homedir)', severity: 'error', labels: [{ span: { line: 4 } }] }
    ])

    const okPaths = lintFixture(
      'src/main/core/paths',
      'probe.ts',
      "import os from 'node:os'; export const h = os.homedir();",
      onTestFinished
    )
    expect(okPaths.diagnostics).toEqual([])
  })

  it('rejects static getInstance() while allowing named exported singletons', ({ onTestFinished }) => {
    const bad = lintFixture(
      'src/main/services',
      'probe.ts',
      [
        'export class FooService {',
        '  private static instance: FooService',
        '  static getInstance() { return FooService.instance }',
        '}'
      ].join('\n'),
      onTestFinished
    )
    expect(bad.status).toBe(1)
    expect(bad.diagnostics).toMatchObject([
      { code: 'main-conventions(no-singleton-get-instance)', severity: 'error', labels: [{ span: { line: 3 } }] }
    ])

    const ok = lintFixture(
      'src/main/services',
      'probe.ts',
      'class FooService {} export const fooService = new FooService()',
      onTestFinished
    )
    expect(ok.diagnostics).toEqual([])
  })

  it('rejects windowManager.create/destroy outside src/main/core/window while allowing open/close', ({
    onTestFinished
  }) => {
    const bad = lintFixture(
      'src/main/services',
      'probe.ts',
      [
        "import { application } from '@application'",
        'declare const windowManager: { create: () => void; destroy: () => void; open: () => void; close: () => void }',
        'windowManager.create()',
        'windowManager.destroy()',
        "application.get('WindowManagerService').create()",
        'windowManager.open()',
        'windowManager.close()'
      ].join('\n'),
      onTestFinished
    )
    expect(bad.status).toBe(1)
    expect(bad.diagnostics).toMatchObject([
      {
        code: 'main-conventions(no-window-manager-create-destroy)',
        severity: 'error',
        labels: [{ span: { line: 3 } }]
      },
      {
        code: 'main-conventions(no-window-manager-create-destroy)',
        severity: 'error',
        labels: [{ span: { line: 4 } }]
      },
      { code: 'main-conventions(no-window-manager-create-destroy)', severity: 'error', labels: [{ span: { line: 5 } }] }
    ])

    const okCoreWindow = lintFixture(
      'src/main/core/window',
      'probe.ts',
      'declare const windowManager: { create: () => void }; windowManager.create()',
      onTestFinished
    )
    expect(okCoreWindow.diagnostics).toEqual([])
  })

  it('rejects async callbacks in withWriteTx while allowing sync callbacks', ({ onTestFinished }) => {
    const result = lintFixture(
      'src/main/data',
      'probe.ts',
      [
        "import { application } from '@application'",
        'const db = application.get("DbService")',
        'db.withWriteTx(async (tx) => tx)',
        'db.withWriteTx(async function (tx) { return tx })',
        'db.withWriteTx((tx) => tx)'
      ].join('\n'),
      onTestFinished
    )
    expect(result.status).toBe(1)
    expect(result.diagnostics).toMatchObject([
      { code: 'main-conventions(no-async-with-write-tx)', severity: 'error', labels: [{ span: { line: 3 } }] },
      { code: 'main-conventions(no-async-with-write-tx)', severity: 'error', labels: [{ span: { line: 4 } }] }
    ])
  })

  it('rejects vi.mocked(application.*).mockReset() in main tests while allowing restoreAllMocks', ({
    onTestFinished
  }) => {
    const result = lintFixture(
      'src/main/services',
      'probe.test.ts',
      [
        "import { vi } from 'vitest'",
        "import { application } from '@application'",
        'vi.mocked(application.getPath).mockReset()',
        'vi.mocked(application.getPath as never).mockReset()',
        'vi.restoreAllMocks()'
      ].join('\n'),
      onTestFinished
    )
    expect(result.status).toBe(1)
    expect(result.diagnostics).toMatchObject([
      { code: 'main-conventions(no-application-mock-reset)', severity: 'error', labels: [{ span: { line: 3 } }] },
      { code: 'main-conventions(no-application-mock-reset)', severity: 'error', labels: [{ span: { line: 4 } }] }
    ])
  })
})
