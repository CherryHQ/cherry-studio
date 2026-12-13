import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { prepareNativeHelper } = require('../scripts/prepare-native.cjs')
const directories: string[] = []

function fixture(arch = 'arm64') {
  const packageRoot = mkdtempSync(join(tmpdir(), 'apple-calendar-prepare-'))
  directories.push(packageRoot)
  const source = join(packageRoot, 'native/Sources/AppleCalendarHelper/CalendarService.swift')
  for (const file of [
    join(packageRoot, 'scripts/build-native.cjs'),
    join(packageRoot, 'native/Package.swift'),
    source
  ]) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'initial source')
    utimesSync(file, 1, 1)
  }
  const helperPath = join(packageRoot, 'dist/native', `darwin-${arch}`, 'cherry-apple-calendar')
  const build = (targetArch: string) => {
    mkdirSync(dirname(helperPath), { recursive: true })
    writeFileSync(helperPath, `${targetArch}: ${readFileSync(source, 'utf8')}`, { mode: 0o755 })
    return helperPath
  }
  return { platform: 'darwin', arch, packageRoot, source, helperPath, build }
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    if (dirname(resolve(directory)) !== resolve(tmpdir()) || !basename(directory).startsWith('apple-calendar-prepare-'))
      throw new Error('Unexpected Apple Calendar test directory')
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('development Apple Calendar helper preparation', () => {
  it.each(['arm64', 'x64'])('builds the missing darwin-%s helper before launching the app', (arch) => {
    const input = fixture(arch)
    expect(prepareNativeHelper(input)).toEqual({ helperPath: input.helperPath, rebuilt: true })
    expect(readFileSync(input.helperPath, 'utf8')).toBe(`${arch}: initial source`)
  })

  it('reuses an up-to-date helper without invoking the compiler', () => {
    const input = fixture()
    input.build(input.arch)
    const result = prepareNativeHelper({
      ...input,
      build: () => {
        throw new Error('Compiler must not run')
      }
    })
    expect(result).toEqual({ helperPath: input.helperPath, rebuilt: false })
  })

  // A helper copied without its execute bit would fail to launch.
  // oxlint-disable-next-line native-platform/explicit-tags -- Windows has no execute bit to remove.
  it.skipIf(process.platform === 'win32')('rebuilds a helper that cannot be executed', () => {
    const input = fixture()
    input.build(input.arch)
    chmodSync(input.helperPath, 0o644)
    expect(prepareNativeHelper(input).rebuilt).toBe(true)
  })

  it('rebuilds after a nested Swift source changes instead of launching an outdated helper', () => {
    const input = fixture()
    input.build(input.arch)
    utimesSync(input.helperPath, 1, 1)
    writeFileSync(input.source, 'updated source')
    expect(prepareNativeHelper(input).rebuilt).toBe(true)
    expect(readFileSync(input.helperPath, 'utf8')).toBe('arm64: updated source')
  })

  it.each([
    ['linux', 'x64'],
    ['win32', 'x64'],
    ['darwin', 'ia32']
  ])('does not block development on unsupported %s-%s hosts', (platform, arch) => {
    expect(
      prepareNativeHelper({
        platform,
        arch,
        packageRoot: '/missing',
        build: () => {
          throw new Error('Unsupported build')
        }
      })
    ).toBeNull()
  })
})
