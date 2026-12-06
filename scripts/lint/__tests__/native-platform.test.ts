import { describe, expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

function diagnostics(source: string, filename = 'probe.native.test.ts') {
  return lintSources({ [filename]: source }).diagnostics.filter(({ code }) => code.startsWith('native-platform('))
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
  it('rejects POSIX mock return values in file service tests', () => {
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
      'src/main/services/file/probe.test.ts'
    )

    expect(result).toMatchObject(
      [4, 5, 6, 9].map((line) => ({
        code: 'native-platform(no-posix-path-mock)',
        labels: [{ span: { line } }]
      }))
    )
  })
})
