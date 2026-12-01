import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const binary = join(dirname(require.resolve('oxlint/package.json')), 'bin/oxlint')
const config = fileURLToPath(new URL('../../../.oxlintrc.json', import.meta.url))
const directory = mkdtempSync(join(tmpdir(), 'cherry-native-platform-lint-'))

afterAll(() => rmSync(directory, { recursive: true, force: true }))

function diagnostics(source: string, filename = 'probe.native.test.ts', fixtureDirectory = directory) {
  const file = join(fixtureDirectory, filename)
  writeFileSync(file, source)
  const result = spawnSync(process.execPath, [binary, '--config', config, '--format', 'json', file], {
    encoding: 'utf8'
  })
  if (result.error) throw result.error
  return JSON.parse(result.stdout).diagnostics
}

describe('native platform tag lint', () => {
  it('rejects a native label on a file the native job cannot select', () => {
    expect(
      diagnostics(`import { it } from 'vitest'; it('works', { tags: ['native/windows'] }, () => {});`, 'probe.test.ts')
    ).toMatchObject([{ code: 'native-platform(explicit-tags)', message: expect.stringContaining('.native.test') }])
  })

  it.each([
    ['probe.test.ts', `it.runIf(process.platform === 'win32')('works', () => {});`],
    [
      'probe.spec.ts',
      `import os from 'node:os'; it.skipIf(os.platform() !== 'darwin').each([0])('works %s', () => {});`
    ],
    ['probe.native.test.ts', `it.runIf(process.platform === 'win32')('works', () => {});`]
  ])('rejects host-gated registration without a tag in %s', (filename, source) => {
    expect(diagnostics(`import { it } from 'vitest'; ${source}`, filename)).toMatchObject([
      { code: 'native-platform(explicit-tags)', message: expect.stringContaining('host-guarded') }
    ])
  })

  it('accepts tags on the case or a containing suite', () => {
    expect(
      diagnostics(`
        import { describe, it as check } from 'vitest';
        check.runIf(process.platform === 'win32')('Windows', { tags: ['native/windows'] }, () => {});
        describe('POSIX', { tags: ['native/macos'] }, () => {
          check.skipIf(process.platform === 'win32')('child case', () => {});
        });
      `)
    ).toEqual([])
  })

  it('allows host reads in fixtures and platform mocks', () => {
    expect(
      diagnostics(
        `
      import os from 'node:os';
      import { it, vi } from 'vitest';
      it('fixture', () => process.platform);
      it('mock', () => vi.spyOn(os, 'platform').mockReturnValue('win32'));
    `,
        'probe.test.ts'
      )
    ).toEqual([])
  })
})

describe('application path fixture lint', () => {
  it('rejects POSIX mock return values in file service tests', ({ onTestFinished }) => {
    const fixtureDirectory = mkdtempSync(join(dirname(config), 'src/main/services/file/lint-probe-'))
    onTestFinished(() => rmSync(fixtureDirectory, { recursive: true, force: true }))
    writeFileSync(
      join(fixtureDirectory, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { noResolve: true, types: [] }, files: ['probe.test.ts'] })
    )

    const result = diagnostics(
      [
        "import { application } from '@application'",
        "import { join, posix } from 'node:path'",
        "import { vi } from 'vitest'",
        "vi.mocked(application.getPath).mockReturnValue('/mock/files')",
        "vi.spyOn(application, 'getPath').mockReturnValueOnce('/missing')",
        "vi.mocked(application.getPath).mockImplementation((key) => '/mock/' + key)",
        "vi.spyOn(application, 'getPath').mockImplementationOnce((key, file) => {",
        '  if (file) return join(key, file)',
        "  return key ? `/mock/${key}` : '/missing'",
        '})',
        'vi.mocked(application.getPath).mockImplementation((key) => join(import.meta.dirname, key))',
        "posix.join('/mock', 'fixture')",
        "vi.spyOn({ getPath: () => '' }, 'getPath').mockReturnValue('/unrelated')"
      ].join('\n'),
      'probe.test.ts',
      fixtureDirectory
    )

    expect(result).toMatchObject(
      [4, 5, 6, 9].map((line) => ({
        code: 'native-platform(no-posix-path-mock)',
        labels: [{ span: { line } }]
      }))
    )
  })
})
