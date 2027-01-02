import { closeSync, openSync, readSync } from 'node:fs'

export type BinaryArch = 'x64' | 'arm64'

const HEAD_BYTES = 4096

function readHead(file: string): Buffer {
  const descriptor = openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(HEAD_BYTES)
    const read = readSync(descriptor, buffer, 0, HEAD_BYTES, 0)
    return buffer.subarray(0, read)
  } finally {
    closeSync(descriptor)
  }
}

function machoArch(cpu: number): BinaryArch | undefined {
  if (cpu === 0x01000007) return 'x64'
  if (cpu === 0x0100000c) return 'arm64'
  return undefined
}

function elfArch(head: Buffer): BinaryArch | undefined {
  if (head.length < 20) return undefined
  const little = head[5] === 1
  const machine = little ? head.readUInt16LE(18) : head.readUInt16BE(18)
  if (machine === 0x3e) return 'x64'
  if (machine === 0xb7) return 'arm64'
  return undefined
}

/** Architectures a Mach-O file carries, including every slice of a universal binary. */
function machoArchitectures(head: Buffer): BinaryArch[] {
  if (head.length < 8) return []
  const magic = head.readUInt32LE(0)
  if (magic === 0xfeedfacf || magic === 0xfeedface) {
    const arch = machoArch(head.readUInt32LE(4))
    return arch ? [arch] : []
  }
  // A universal binary lists its slices big-endian, each 20 bytes: cputype, cpusubtype, offset, size, align.
  if (magic === 0xbebafeca) {
    const count = head.readUInt32BE(4)
    const archs: BinaryArch[] = []
    for (let index = 0; index < count; index += 1) {
      const at = 8 + index * 20
      if (at + 4 > head.length) break
      const arch = machoArch(head.readUInt32BE(at))
      if (arch) archs.push(arch)
    }
    return archs
  }
  return []
}

function peArch(head: Buffer): BinaryArch | undefined {
  if (head.length < 0x40 || head[0] !== 0x4d || head[1] !== 0x5a) return undefined
  const headerOffset = head.readUInt32LE(0x3c)
  if (headerOffset + 6 > head.length) return undefined
  if (head.toString('latin1', headerOffset, headerOffset + 4) !== 'PE\0\0') return undefined
  const machine = head.readUInt16LE(headerOffset + 4)
  if (machine === 0x8664) return 'x64'
  if (machine === 0xaa64) return 'arm64'
  return undefined
}

/**
 * The architectures an executable targets, read from its own header rather than from the folder it
 * came in. An offline import copies files a user supplied, so the header is the only evidence that
 * the binary can load on this machine.
 */
export function binaryArchitectures(file: string): BinaryArch[] {
  const head = readHead(file)
  if (head.length >= 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
    const arch = elfArch(head)
    return arch ? [arch] : []
  }
  const macho = machoArchitectures(head)
  if (macho.length > 0) return macho
  const pe = peArch(head)
  return pe ? [pe] : []
}

export function currentArch(): BinaryArch {
  return process.arch === 'arm64' ? 'arm64' : 'x64'
}
