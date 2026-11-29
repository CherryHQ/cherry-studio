import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { inspectPeBuffer, parseMachOBuildVersion, verifyLegacyBinaryAbi } from '../packaging/verify-legacy-abi'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Build a minimal 64-bit PE image with one import descriptor containing `dllName` and `functionNames`.
 * Keeps section layout simple (single `.rdata` section at RVA 0x2000, file offset 0x200) so tests can
 * validate import-table checks without real binary fixtures.
 */
function buildSyntheticPe64({
  dllName = 'KERNEL32.dll',
  functionNames = ['GetLastError'],
  extraBytes = Buffer.alloc(0)
}: {
  dllName?: string
  functionNames?: string[]
  extraBytes?: Buffer
} = {}): Buffer {
  const peOffset = 0x80
  const coffSize = 24
  const optSize = 240
  const secSize = 40
  const rawOffset = 0x200
  const rdataRva = 0x2000

  const buffer = Buffer.alloc(0x1000 + extraBytes.length)
  buffer.writeUInt16LE(0x5a4d, 0) // MZ
  buffer.writeUInt32LE(peOffset, 0x3c)
  buffer.write('PE\0\0', peOffset, 'ascii')
  buffer.writeUInt16LE(0x8664, peOffset + 4) // AMD64
  buffer.writeUInt16LE(1, peOffset + 6) // NumberOfSections
  buffer.writeUInt16LE(optSize, peOffset + 20)

  const optOffset = peOffset + coffSize
  buffer.writeUInt16LE(0x20b, optOffset) // PE32+
  buffer.writeUInt16LE(6, optOffset + 40) // OS major
  buffer.writeUInt16LE(1, optOffset + 42) // OS minor
  buffer.writeUInt16LE(6, optOffset + 48) // Subsystem major
  buffer.writeUInt16LE(1, optOffset + 50) // Subsystem minor
  buffer.writeUInt32LE(rdataRva, optOffset + 112 + 8) // Import directory RVA
  buffer.writeUInt32LE(40, optOffset + 112 + 12)

  const secOffset = optOffset + optSize
  buffer.write('.rdata\0\0', secOffset, 'ascii')
  buffer.writeUInt32LE(0x800, secOffset + 8)
  buffer.writeUInt32LE(rdataRva, secOffset + 12)
  buffer.writeUInt32LE(0x800, secOffset + 16)
  buffer.writeUInt32LE(rawOffset, secOffset + 20)

  // Descriptor table: 2 entries * 20 bytes = 40 bytes (1 valid + 1 null terminator)
  let cursor = rawOffset + 40
  const iltFileOffset = cursor
  const iltRva = rdataRva + (iltFileOffset - rawOffset)
  cursor += (functionNames.length + 1) * 8

  const dllFileOffset = cursor
  const dllRva = rdataRva + (dllFileOffset - rawOffset)
  buffer.write(`${dllName}\0`, dllFileOffset, 'ascii')
  cursor += dllName.length + 1

  buffer.writeUInt32LE(iltRva, rawOffset) // OriginalFirstThunk
  buffer.writeUInt32LE(dllRva, rawOffset + 12) // Name RVA
  buffer.writeUInt32LE(iltRva, rawOffset + 16) // FirstThunk

  functionNames.forEach((fn, index) => {
    const hintNameOffset = cursor
    const hintNameRva = rdataRva + (hintNameOffset - rawOffset)
    buffer.writeUInt16LE(0, hintNameOffset)
    buffer.write(`${fn}\0`, hintNameOffset + 2, 'ascii')
    buffer.writeBigUInt64LE(BigInt(hintNameRva), iltFileOffset + index * 8)
    cursor += 2 + fn.length + 1
  })

  if (extraBytes.length > 0) {
    extraBytes.copy(buffer, cursor)
  }
  return buffer
}

function createAppOutDir(platform: 'win32' | 'darwin'): { appOutDir: string; resourcesDir: string } {
  const appOutDir = mkdtempSync(path.join(tmpdir(), 'cherry-abi-gate-'))
  tempDirs.push(appOutDir)
  const resourcesDir =
    platform === 'darwin'
      ? path.join(appOutDir, 'Cherry Studio.app/Contents/Resources')
      : path.join(appOutDir, 'resources')
  mkdirSync(path.join(resourcesDir, 'app.asar.unpacked'), { recursive: true })
  mkdirSync(path.join(resourcesDir, 'binaries'), { recursive: true })
  return { appOutDir, resourcesDir }
}

describe('inspectPeBuffer', () => {
  it('accepts clean Win7 PE binaries using KERNEL32 APIs', () => {
    const pe = buildSyntheticPe64({ dllName: 'KERNEL32.dll', functionNames: ['GetLastError', 'CloseHandle'] })
    expect(inspectPeBuffer(pe)).toEqual({
      osVersion: '6.1',
      subsystemVersion: '6.1',
      dlls: ['KERNEL32.dll'],
      badDlls: [],
      badFunctions: [],
      goVersion: null
    })
  })

  it('flags Win8+ DLLs, functions, and Go 1.21+ toolchain strings', () => {
    const pe = buildSyntheticPe64({
      dllName: 'api-ms-win-core-synch-l1-2-0.dll',
      functionNames: ['WaitOnAddress', 'GetSystemTimePreciseAsFileTime'],
      extraBytes: Buffer.from('\0go1.23.4\0', 'ascii')
    })
    const report = inspectPeBuffer(pe)
    expect(report?.badDlls).toEqual(['api-ms-win-core-synch-l1-2-0.dll'])
    expect(report?.badFunctions).toEqual([
      'api-ms-win-core-synch-l1-2-0.dll!WaitOnAddress',
      'api-ms-win-core-synch-l1-2-0.dll!GetSystemTimePreciseAsFileTime'
    ])
    expect(report?.goVersion).toBe('go1.23.4')
  })
})

describe('parseMachOBuildVersion', () => {
  it('parses both LC_BUILD_VERSION minos and LC_VERSION_MIN_MACOSX version', () => {
    const sample = `
      cmd LC_BUILD_VERSION
  cmdsize 32
 platform 1
    minos 14.0
      sdk 15.5
      cmd LC_VERSION_MIN_MACOSX
  cmdsize 16
  version 10.15
      sdk 14.5
`
    expect(parseMachOBuildVersion(sample)).toEqual(['14.0', '10.15'])
  })
})

describe('verifyLegacyBinaryAbi', () => {
  it('rejects Win8+ PE imports and modern Go runtimes in win7 builds', () => {
    const { appOutDir, resourcesDir } = createAppOutDir('win32')
    writeFileSync(
      path.join(resourcesDir, 'app.asar.unpacked/bad.node'),
      buildSyntheticPe64({ dllName: 'bcryptprimitives.dll', functionNames: ['ProcessPrng'] })
    )
    writeFileSync(
      path.join(resourcesDir, 'binaries/go-tool.exe'),
      buildSyntheticPe64({ extraBytes: Buffer.from('runtime go1.23.12 ', 'ascii') })
    )

    expect(() =>
      verifyLegacyBinaryAbi({ appOutDir, resourcesDir, platform: 'win32', arch: 'x64', legacyTarget: 'win7' })
    ).toThrow(/Legacy win7 ABI verification failed:[\s\S]*bad\.node[\s\S]*go-tool\.exe/)
  })

  it('rejects wrong-arch or minos > 12.0 Mach-O binaries in mac12 builds and allows cherry-system-speech', () => {
    const { appOutDir, resourcesDir } = createAppOutDir('darwin')
    const machoMagic = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00])
    const goodAddon = path.join(resourcesDir, 'app.asar.unpacked/good.node')
    const wrongArchAddon = path.join(resourcesDir, 'app.asar.unpacked/permissions.node')
    const tooNewAddon = path.join(resourcesDir, 'app.asar.unpacked/vec0.dylib')
    const gatedSpeechHelper = path.join(resourcesDir, 'binaries/cherry-system-speech')

    for (const target of [goodAddon, wrongArchAddon, tooNewAddon, gatedSpeechHelper]) {
      writeFileSync(target, machoMagic)
    }

    const execStub = vi.fn((cmd: string, args: string[]) => {
      const file = args[args.length - 1]
      if (cmd === 'lipo') {
        return file === wrongArchAddon ? 'arm64\n' : 'x86_64\n'
      }
      if (file === tooNewAddon || file === gatedSpeechHelper) {
        return 'cmd LC_BUILD_VERSION\n platform 1\n minos 14.0\n sdk 15.5\n'
      }
      return 'cmd LC_BUILD_VERSION\n platform 1\n minos 12.0\n sdk 15.5\n'
    })

    expect(() =>
      verifyLegacyBinaryAbi({
        appOutDir,
        resourcesDir,
        platform: 'darwin',
        arch: 'x64',
        legacyTarget: 'mac12',
        execFileSyncFn: execStub
      })
    ).toThrow(/Legacy mac12 ABI verification failed:/)

    // Removing the bad files leaves goodAddon + gated cherry-system-speech, which passes cleanly.
    rmSync(wrongArchAddon)
    rmSync(tooNewAddon)
    expect(
      verifyLegacyBinaryAbi({
        appOutDir,
        resourcesDir,
        platform: 'darwin',
        arch: 'x64',
        legacyTarget: 'mac12',
        execFileSyncFn: execStub
      })
    ).toEqual({ checkedFiles: 2, violations: [] })
  })
})
