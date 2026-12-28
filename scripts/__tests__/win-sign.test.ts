import type * as childProcessModule from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// CJS captures execSync when loaded; stub it before requiring the signing hook.
const require = createRequire(import.meta.url)
const childProcess = require('child_process') as typeof childProcessModule
const execSync = vi.spyOn(childProcess, 'execSync')
const sign = require('../packaging/win-sign').default as (configuration: { path: string }) => Promise<void>
const builderRequire = createRequire(require.resolve('electron-builder/package.json'))
const { getConfig } = builderRequire('app-builder-lib/out/util/config/config')
const { WindowsSignToolManager } = builderRequire('app-builder-lib/out/codeSign/windowsSignToolManager')
const prebuilds = path.resolve(import.meta.dirname, '../../node_modules/selection-hook/prebuilds')
let directory: string

function fixture(platform: string, name = 'node_modules/example/native.node'): string {
  const file = path.join(directory, name)
  mkdirSync(path.dirname(file), { recursive: true })
  copyFileSync(path.join(prebuilds, platform, 'selection-hook.node'), file)
  return file
}

function signedFixture(name: string, options: { pe32?: boolean } = {}): string {
  const file = path.join(directory, name)
  mkdirSync(path.dirname(file), { recursive: true })
  const base = readFileSync(path.join(prebuilds, 'win32-x64', 'selection-hook.node'))
  const certPayload = Buffer.alloc(24, 0xab)

  if (options.pe32) {
    const buf = Buffer.alloc(312)
    base.copy(buf, 0, 0, 64)
    buf.writeUInt32LE(64, 0x3c)
    buf.writeUInt32LE(0x00004550, 64)
    buf.writeUInt16LE(224, 64 + 20)
    buf.writeUInt16LE(0x010b, 64 + 24)
    buf.writeUInt32LE(16, 64 + 24 + 92)
    buf.writeUInt32LE(buf.length, 64 + 24 + 128)
    buf.writeUInt32LE(certPayload.length, 64 + 24 + 132)
    writeFileSync(file, Buffer.concat([buf, certPayload]))
    return file
  }

  const raw = Buffer.from(base)
  const peOffset = raw.readUInt32LE(0x3c)
  const optOffset = peOffset + 24
  expect(raw.readUInt16LE(optOffset)).toBe(0x020b)
  raw.writeUInt32LE(raw.length, optOffset + 144)
  raw.writeUInt32LE(certPayload.length, optOffset + 148)
  writeFileSync(file, Buffer.concat([raw, certPayload]))
  return file
}

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'cherry-win-sign-'))
  vi.stubEnv('WIN_SIGN', 'true')
  vi.stubEnv('CHERRY_CERT_PATH', 'test-cert')
  vi.stubEnv('CHERRY_CERT_KEY', 'test-key')
  vi.stubEnv('CHERRY_CERT_CSP', 'test-csp')
  vi.stubEnv('WIN_SIGN_TIMESTAMP_URLS', 'https://timestamp.test')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
  execSync.mockImplementation((command: string) => {
    const file = command.match(/"([^"]+)"$/)?.[1]
    if (!file) throw new Error('Missing signing target')
    writeFileSync(`${file}.signed`, readFileSync(file))
    return Buffer.alloc(0)
  })
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.mocked(console.log).mockRestore()
  vi.mocked(console.warn).mockRestore()
  vi.mocked(console.error).mockRestore()
  vi.mocked(Atomics.wait).mockRestore()
  execSync.mockReset()
})

afterAll(() => execSync.mockRestore())

describe('Windows signing format policy', () => {
  it('signs each Windows binary once with the effective desktop configuration', async () => {
    const projectDir = path.resolve(import.meta.dirname, '../..')
    const config = await getConfig(projectDir, path.join(projectDir, 'electron-builder.yml'))
    const manager = new WindowsSignToolManager({
      platformSpecificBuildOptions: config.win,
      appInfo: { productName: 'Cherry Studio', type: 'commonjs', computePackageUrl: async () => null },
      info: { getWorkspaceRoot: async () => projectDir },
      getCscLink: () => null
    })
    for (const name of ['native.node', 'setup.exe', 'portable.exe']) {
      const file = fixture('win32-x64', name)
      const commands: string[] = []
      execSync.mockImplementation((command: string) => {
        commands.push(command)
        return Buffer.alloc(0)
      })

      await expect(manager.signFile({ path: file, options: config.win })).resolves.toBe(true)
      expect(commands).toHaveLength(1)
      expect(commands[0]).toContain('/fd sha256')
      expect(commands[0]).toContain('/td sha256')
      expect(commands[0]).toContain('/tr "https://timestamp.test"')
    }
  })

  it.each(['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'])(
    'keeps the %s prebuild without attempting Windows signing',
    async (platform) => {
      const file = fixture(platform)
      const original = readFileSync(file)
      execSync.mockImplementation(() => {
        throw new Error('Foreign binary reached SignTool')
      })

      await expect(sign({ path: file })).resolves.toBeUndefined()
      expect(readFileSync(file)).toEqual(original)
      expect(existsSync(`${file}.signed`)).toBe(false)
    }
  )

  it.each(['win32-x64', 'win32-arm64'])('signs the actual %s prebuild', async (platform) => {
    const file = fixture(platform)
    await sign({ path: file })
    expect(readFileSync(`${file}.signed`)).toEqual(readFileSync(file))
  })

  it.each(['.dll', '.so', '.dylib', '.NODE'])('also skips foreign dependency libraries named %s', async (extension) => {
    const file = fixture('linux-x64', `node_modules/another-library/native${extension}`)
    execSync.mockImplementation(() => {
      throw new Error('Foreign binary reached SignTool')
    })
    await expect(sign({ path: file })).resolves.toBeUndefined()
  })

  it.each(['app.exe', 'setup.exe', 'node_modules/example/helper.exe', 'resources/native.node'])(
    'rejects a foreign binary at a required Windows target: %s',
    async (name) => {
      const file = fixture('linux-x64', name)
      await expect(sign({ path: file })).rejects.toThrow('Expected a Windows PE binary')
      expect(existsSync(`${file}.signed`)).toBe(false)
    }
  )

  it.each(['app.exe', 'node_modules/example/native.dll'])('signs Windows PE files named %s', async (name) => {
    const file = fixture('win32-x64', name)
    await sign({ path: file })
    expect(readFileSync(`${file}.signed`)).toEqual(readFileSync(file))
  })

  it.each(['empty', 'truncated', 'unknown', 'bad-offset', 'bad-signature'])(
    'rejects a %s native binary before signing',
    async (kind) => {
      const file = fixture('win32-x64')
      const binary = readFileSync(file)
      if (kind === 'bad-offset') binary.writeUInt32LE(0xffffffff, 0x3c)
      if (kind === 'bad-signature') binary.writeUInt32LE(0, binary.readUInt32LE(0x3c))
      writeFileSync(
        file,
        kind === 'empty'
          ? Buffer.alloc(0)
          : kind === 'truncated'
            ? binary.subarray(0, 63)
            : kind === 'unknown'
              ? Buffer.alloc(64)
              : binary
      )

      await expect(sign({ path: file })).rejects.toThrow(
        /Truncated native binary|Invalid or unsupported Windows PE binary/
      )
      expect(existsSync(`${file}.signed`)).toBe(false)
    }
  )

  it('propagates unreadable-file errors', async () => {
    await expect(sign({ path: path.join(directory, 'missing.node') })).rejects.toThrow('ENOENT')
  })

  it('does not swallow a Windows signing failure after retries', async () => {
    const file = fixture('win32-x64')
    execSync.mockImplementation(() => {
      throw new Error('Certificate signing failed')
    })
    await expect(sign({ path: file })).rejects.toThrow('Certificate signing failed')
    expect(existsSync(`${file}.signed`)).toBe(false)
  })

  it('recovers from a transient signing failure', async () => {
    const file = fixture('win32-x64')
    execSync.mockImplementationOnce(() => {
      throw new Error('Temporary timestamp failure')
    })
    await sign({ path: file })
    expect(readFileSync(`${file}.signed`)).toEqual(readFileSync(file))
  })

  it.each(['msi', 'appx'])(
    'leaves %s validation to SignTool instead of skipping non-PE installers',
    async (extension) => {
      const file = path.join(directory, `setup.${extension}`)
      writeFileSync(file, 'installer container')
      await sign({ path: file })
      expect(readFileSync(`${file}.signed`, 'utf8')).toBe('installer container')
      execSync.mockImplementation(() => {
        throw new Error('Invalid installer')
      })
      await expect(sign({ path: file })).rejects.toThrow('Invalid installer')
    }
  )

  it('does not require files or credentials when signing is disabled', async () => {
    vi.stubEnv('WIN_SIGN', '')
    await expect(sign({ path: path.join(directory, 'missing.node') })).resolves.toBeUndefined()
  })

  it('caches signed node_modules binaries by SHA-256 and never caches top-level executables', async () => {
    const cacheDir = path.join(directory, 'win-sign-cache')
    vi.stubEnv('CHERRY_WIN_SIGN_CACHE_DIR', cacheDir)
    execSync.mockImplementation((command: string) => {
      const file = command.match(/"([^"]+)"$/)?.[1]
      if (!file) throw new Error('Missing signing target')
      const raw = readFileSync(file)
      writeFileSync(file, Buffer.concat([raw, Buffer.from(':SIGNED')]))
      return Buffer.alloc(0)
    })

    const depA = fixture('win32-x64', 'node_modules/example-a/native.node')
    const unsignedBytes = readFileSync(depA)
    await sign({ path: depA })
    expect(execSync).toHaveBeenCalledTimes(1)
    expect(readFileSync(depA).subarray(unsignedBytes.length).toString()).toBe(':SIGNED')

    // Identical unsigned bytes at another path hit the cache without spawning signtool.
    const depB = fixture('win32-x64', 'node_modules/example-b/native.node')
    writeFileSync(depB, unsignedBytes)
    await sign({ path: depB })
    expect(execSync).toHaveBeenCalledTimes(1)
    expect(readFileSync(depB)).toEqual(readFileSync(depA))

    // Changing certificate key misses the cache.
    vi.stubEnv('CHERRY_CERT_KEY', 'rotated-key')
    const depC = fixture('win32-x64', 'node_modules/example-c/native.node')
    writeFileSync(depC, unsignedBytes)
    await sign({ path: depC })
    expect(execSync).toHaveBeenCalledTimes(2)

    // Non-node_modules files never bypass signtool via the cache even with identical bytes.
    const appExe = fixture('win32-x64', 'app.exe')
    writeFileSync(appExe, unsignedBytes)
    await sign({ path: appExe })
    expect(execSync).toHaveBeenCalledTimes(3)
  })

  it.each([
    { name: 'node_modules/ripgrep/bin/rg.exe', pe32: false },
    { name: 'node_modules/example/vcruntime140.dll', pe32: false },
    { name: 'node_modules/legacy/helper32.dll', pe32: true }
  ])('skips verified upstream-signed third-party binary $name', async ({ name, pe32 }) => {
    const commands: string[] = []
    execSync.mockImplementation((command: string) => {
      commands.push(command)
      return Buffer.alloc(0)
    })

    const file = signedFixture(name, { pe32 })
    const before = readFileSync(file)
    await expect(sign({ path: file })).resolves.toBeUndefined()

    expect(commands).toEqual([`signtool verify /pa /q "${file}"`])
    expect(existsSync(`${file}.signed`)).toBe(false)
    expect(readFileSync(file)).toEqual(before)
  })

  it('re-signs node_modules dll when upstream Authenticode verification fails', async () => {
    const commands: string[] = []
    execSync.mockImplementation((command: string) => {
      commands.push(command)
      if (command.startsWith('signtool verify')) {
        throw new Error('SignTool Error: A certificate chain processed, but terminated in a root certificate')
      }
      const file = command.match(/"([^"]+)"$/)?.[1]
      if (!file) throw new Error('Missing signing target')
      writeFileSync(`${file}.signed`, readFileSync(file))
      return Buffer.alloc(0)
    })

    const file = signedFixture('node_modules/example/untrusted.dll')
    await expect(sign({ path: file })).resolves.toBeUndefined()

    expect(commands[0]).toBe(`signtool verify /pa /q "${file}"`)
    expect(commands[1]).toContain('signtool sign')
    expect(existsSync(`${file}.signed`)).toBe(true)
  })

  it('does not invoke signtool verify for unsigned node_modules dll or exe', async () => {
    const commands: string[] = []
    execSync.mockImplementation((command: string) => {
      commands.push(command)
      const file = command.match(/"([^"]+)"$/)?.[1]
      if (!file) throw new Error('Missing signing target')
      writeFileSync(`${file}.signed`, readFileSync(file))
      return Buffer.alloc(0)
    })

    for (const name of ['node_modules/example/unsigned.dll', 'node_modules/example/unsigned.exe']) {
      commands.length = 0
      const file = fixture('win32-x64', name)
      await sign({ path: file })
      expect(commands).toHaveLength(1)
      expect(commands[0]).toContain('signtool sign')
    }
  })

  it.each(['app.exe', 'resources/helper.exe', 'node_modules/example/native.node'])(
    'always signs %s even when an embedded PE signature is present',
    async (name) => {
      const commands: string[] = []
      execSync.mockImplementation((command: string) => {
        commands.push(command)
        const file = command.match(/"([^"]+)"$/)?.[1]
        if (!file) throw new Error('Missing signing target')
        writeFileSync(`${file}.signed`, readFileSync(file))
        return Buffer.alloc(0)
      })

      const file = signedFixture(name)
      await sign({ path: file })

      expect(commands).toHaveLength(1)
      expect(commands[0]).toContain('signtool sign')
      expect(existsSync(`${file}.signed`)).toBe(true)
    }
  )
})
