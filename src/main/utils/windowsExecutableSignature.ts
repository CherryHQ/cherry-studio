import fs from 'node:fs'

import { application } from '@application'
import { isWin } from '@main/core/platform'

const IMAGE_DIRECTORY_ENTRY_SECURITY = 4
const IMAGE_DOS_SIGNATURE = 0x5a4d
const IMAGE_NT_SIGNATURE = 0x00004550
const IMAGE_NT_OPTIONAL_HDR32_MAGIC = 0x10b
const IMAGE_NT_OPTIONAL_HDR64_MAGIC = 0x20b
const PE_HEADER_SIZE = 0x18 + 0x70 + (IMAGE_DIRECTORY_ENTRY_SECURITY + 1) * 8

/**
 * True when the PE file embeds an Authenticode certificate table (signed builds).
 * Does not validate the signature chain; unsigned nightlies have an empty table.
 */
export function hasPeAuthenticodeSignature(filePath: string): boolean {
  const handle = fs.openSync(filePath, 'r')
  try {
    const dosHeader = Buffer.alloc(0x40)
    if (fs.readSync(handle, dosHeader, 0, dosHeader.length, 0) < dosHeader.length) return false
    if (dosHeader.readUInt16LE(0) !== IMAGE_DOS_SIGNATURE) return false

    const peHeader = Buffer.alloc(PE_HEADER_SIZE)
    const bytesRead = fs.readSync(handle, peHeader, 0, peHeader.length, dosHeader.readUInt32LE(0x3c))
    return hasCertificateTable(peHeader.subarray(0, bytesRead), 0)
  } finally {
    fs.closeSync(handle)
  }
}

function hasCertificateTable(header: Buffer, peOffset: number): boolean {
  if (peOffset + 0x1a > header.length) {
    return false
  }

  if (header.readUInt32LE(peOffset) !== IMAGE_NT_SIGNATURE) {
    return false
  }

  const optionalHeaderOffset = peOffset + 0x18
  const magic = header.readUInt16LE(optionalHeaderOffset)
  const dataDirectoryOffset =
    magic === IMAGE_NT_OPTIONAL_HDR64_MAGIC
      ? optionalHeaderOffset + 0x70
      : magic === IMAGE_NT_OPTIONAL_HDR32_MAGIC
        ? optionalHeaderOffset + 0x60
        : -1
  if (dataDirectoryOffset < 0) {
    return false
  }

  const securityDirectoryOffset = dataDirectoryOffset + IMAGE_DIRECTORY_ENTRY_SECURITY * 8
  if (securityDirectoryOffset + 8 > header.length) {
    return false
  }

  const certificateSize = header.readUInt32LE(securityDirectoryOffset + 4)
  return certificateSize > 0
}

export function hasPeAuthenticodeSignatureInBuffer(buffer: Buffer): boolean {
  if (buffer.length < 0x40 || buffer.readUInt16LE(0) !== IMAGE_DOS_SIGNATURE) {
    return false
  }

  return hasCertificateTable(buffer, buffer.readUInt32LE(0x3c))
}

let cachedRunningExecutableSigned: boolean | undefined

/** Cached per process; the running executable path does not change after launch. */
export function isRunningWindowsExecutableSigned(): boolean {
  if (!isWin) return false
  if (cachedRunningExecutableSigned === undefined) {
    cachedRunningExecutableSigned = hasPeAuthenticodeSignature(application.getPath('app.exe_file'))
  }
  return cachedRunningExecutableSigned
}
