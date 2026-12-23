import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { hasPeAuthenticodeSignature, hasPeAuthenticodeSignatureInBuffer } from '../windowsExecutableSignature'

const IMAGE_DIRECTORY_ENTRY_SECURITY = 4

function buildPeBuffer(certificateSize: number, peOffset = 0x80): Buffer {
  const optionalHeaderOffset = peOffset + 0x18
  const securityDirectoryOffset = optionalHeaderOffset + 0x70 + IMAGE_DIRECTORY_ENTRY_SECURITY * 8
  const buffer = Buffer.alloc(securityDirectoryOffset + 8)
  buffer.writeUInt16LE(0x5a4d, 0)
  buffer.writeUInt32LE(peOffset, 0x3c)
  buffer.writeUInt32LE(0x00004550, peOffset)
  buffer.writeUInt16LE(0x20b, optionalHeaderOffset)
  buffer.writeUInt32LE(0x200, securityDirectoryOffset)
  buffer.writeUInt32LE(certificateSize, securityDirectoryOffset + 4)
  return buffer
}

const tempDirs: string[] = []

function writeTempPe(buffer: Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pe-signature-test-'))
  tempDirs.push(dir)
  const filePath = path.join(dir, 'app.exe')
  fs.writeFileSync(filePath, buffer)
  return filePath
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('hasPeAuthenticodeSignatureInBuffer', () => {
  it('returns false when the certificate table is empty', () => {
    expect(hasPeAuthenticodeSignatureInBuffer(buildPeBuffer(0))).toBe(false)
  })

  it('returns true when the certificate table is present', () => {
    expect(hasPeAuthenticodeSignatureInBuffer(buildPeBuffer(1024))).toBe(true)
  })

  it('returns false for non-PE input', () => {
    expect(hasPeAuthenticodeSignatureInBuffer(Buffer.from('not a pe file'))).toBe(false)
  })

  it('returns false when the optional header magic is unknown', () => {
    const peOffset = 0x80
    const optionalHeaderOffset = peOffset + 0x18
    const bogusCertificateSizeOffset = optionalHeaderOffset + IMAGE_DIRECTORY_ENTRY_SECURITY * 8 + 3
    const buffer = Buffer.alloc(bogusCertificateSizeOffset + 4)
    buffer.writeUInt16LE(0x5a4d, 0)
    buffer.writeUInt32LE(peOffset, 0x3c)
    buffer.writeUInt32LE(0x00004550, peOffset)
    buffer.writeUInt16LE(0x999, optionalHeaderOffset)
    buffer.writeUInt32LE(1024, bogusCertificateSizeOffset)

    expect(hasPeAuthenticodeSignatureInBuffer(buffer)).toBe(false)
    expect(hasPeAuthenticodeSignature(writeTempPe(buffer))).toBe(false)
  })

  it('returns false when the optional header is truncated', () => {
    const buffer = Buffer.alloc(0x40)
    buffer.writeUInt16LE(0x5a4d, 0)
    buffer.writeUInt32LE(0x28, 0x3c)
    buffer.writeUInt32LE(0x00004550, 0x28)

    expect(hasPeAuthenticodeSignatureInBuffer(buffer)).toBe(false)
  })
})

describe('hasPeAuthenticodeSignature', () => {
  it('reads the PE header when a large DOS stub pushes e_lfanew past 512 bytes', () => {
    const buffer = buildPeBuffer(1024, 0x200)
    expect(hasPeAuthenticodeSignatureInBuffer(buffer)).toBe(true)

    expect(hasPeAuthenticodeSignature(writeTempPe(buffer))).toBe(true)
  })

  it('returns false for a PE file without a certificate table', () => {
    expect(hasPeAuthenticodeSignature(writeTempPe(buildPeBuffer(0, 0x200)))).toBe(false)
  })
})
