import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  APP_LOCAL_MSVC_DLLS,
  auditPeRuntimeHygiene,
  bundleAppLocalMsvcRuntime,
  parseCliArgs,
  parsePeImportedDlls
} from '../packaging/build-win-rust-installer.js'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Build a minimal valid PE32+ image containing one `.idata` section whose Import Directory
 * references `dllNames` so our PE hygiene scanner can be tested without Windows toolchains.
 */
function buildMockPe64WithImports(dllNames: string[]): Buffer {
  const buf = Buffer.alloc(0x1000, 0)
  // DOS header: MZ + e_lfanew = 0x80
  buf.writeUInt16LE(0x5a4d, 0)
  const peOff = 0x80
  buf.writeUInt32LE(peOff, 0x3c)
  // PE\0\0 + COFF header (1 section, SizeOfOptionalHeader = 240)
  buf.writeUInt32LE(0x00004550, peOff)
  buf.writeUInt16LE(1, peOff + 6)
  const optSize = 240
  buf.writeUInt16LE(optSize, peOff + 20)

  // Optional header (PE32+ magic 0x20b, NumberOfRvaAndSizes = 16)
  const optOff = peOff + 24
  buf.writeUInt16LE(0x020b, optOff)
  buf.writeUInt32LE(16, optOff + 108)
  // DataDirectory[1] (Import Table): RVA = 0x2000, Size = 0x200
  const importRva = 0x2000
  buf.writeUInt32LE(importRva, optOff + 120)
  buf.writeUInt32LE(0x200, optOff + 124)

  // Section header 0: VirtualSize = 0x400, VirtualAddress = 0x2000, RawSize = 0x400, RawPtr = 0x400
  const secOff = optOff + optSize
  buf.write('.idata', secOff, 'ascii')
  buf.writeUInt32LE(0x400, secOff + 8)
  buf.writeUInt32LE(importRva, secOff + 12)
  buf.writeUInt32LE(0x400, secOff + 16)
  const rawBase = 0x400
  buf.writeUInt32LE(rawBase, secOff + 20)

  // Write IMAGE_IMPORT_DESCRIPTOR array at rawBase, DLL name strings starting at rawBase + 0x100
  let strCursor = 0x100
  dllNames.forEach((dll, idx) => {
    const descOff = rawBase + idx * 20
    const nameRva = importRva + strCursor
    buf.writeUInt32LE(nameRva, descOff + 12)
    buf.write(`${dll}\0`, rawBase + strCursor, 'ascii')
    strCursor += dll.length + 1
  })
  return buf
}

describe('build-win-rust-installer', () => {
  it('parses PE32+ imported DLLs and blocks legacy VC++ 8.0 and dynamic CRT on static Rust binaries', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'win-rust-pe-'))
    tempDirs.push(dir)

    const cleanStatic = path.join(dir, 'cherry-launcher.exe')
    writeFileSync(cleanStatic, buildMockPe64WithImports(['KERNEL32.dll', 'USER32.dll', 'ADVAPI32.dll']))
    expect(parsePeImportedDlls(readFileSync(cleanStatic))).toEqual(['kernel32.dll', 'user32.dll', 'advapi32.dll'])
    expect(() => auditPeRuntimeHygiene(cleanStatic, { requireStaticCrt: true })).not.toThrow()

    const dynamicRust = path.join(dir, 'bad-rust.exe')
    writeFileSync(dynamicRust, buildMockPe64WithImports(['KERNEL32.dll', 'VCRUNTIME140.dll']))
    expect(() => auditPeRuntimeHygiene(dynamicRust, { requireStaticCrt: false })).not.toThrow()
    expect(() => auditPeRuntimeHygiene(dynamicRust, { requireStaticCrt: true })).toThrow('expected +crt-static')

    const legacyVc8 = path.join(dir, 'legacy-addon.node')
    writeFileSync(legacyVc8, buildMockPe64WithImports(['KERNEL32.dll', 'MSVCR80.dll']))
    expect(() => auditPeRuntimeHygiene(legacyVc8, { requireStaticCrt: false })).toThrow(
      'forbidden legacy VC++ runtime import "msvcr80.dll"'
    )
  })

  it('copies App-local MSVC 14.x runtime DLLs into the unpacked application directory', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'win-rust-msvc-'))
    tempDirs.push(dir)
    const redistDir = path.join(dir, 'redist')
    const unpackedDir = path.join(dir, 'win-unpacked')
    mkdirSync(redistDir, { recursive: true })
    mkdirSync(unpackedDir, { recursive: true })

    for (const dll of APP_LOCAL_MSVC_DLLS) {
      writeFileSync(path.join(redistDir, dll), `dll:${dll}`)
    }

    const copied = bundleAppLocalMsvcRuntime(unpackedDir, [redistDir])
    expect(copied).toEqual(APP_LOCAL_MSVC_DLLS)
    for (const dll of APP_LOCAL_MSVC_DLLS) {
      expect(readFileSync(path.join(unpackedDir, dll), 'utf8')).toBe(`dll:${dll}`)
    }
  })

  it('parses CLI architecture and preview options', () => {
    expect(parseCliArgs(['--arch', 'all', '--preview'])).toEqual({
      arches: ['x64', 'arm64'],
      preview: true,
      distDir: 'dist'
    })
    expect(parseCliArgs(['--arch', 'x64,arm64', '--dist', 'out'])).toEqual({
      arches: ['x64', 'arm64'],
      preview: false,
      distDir: 'out'
    })
  })
})
