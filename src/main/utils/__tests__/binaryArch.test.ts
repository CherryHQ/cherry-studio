import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { binaryArchitectures, currentArch } from '../binaryArch'

let workDir: string

function writeBinary(name: string, header: Buffer): string {
  const file = path.join(workDir, name)
  writeFileSync(file, header)
  return file
}

function elfHeader(machine: number): Buffer {
  const header = Buffer.alloc(64)
  header.write('\x7fELF', 0, 'latin1')
  header[4] = 2 // 64-bit
  header[5] = 1 // little-endian
  header.writeUInt16LE(machine, 18)
  return header
}

function machoHeader(cpu: number): Buffer {
  const header = Buffer.alloc(32)
  header.writeUInt32LE(0xfeedfacf, 0)
  header.writeUInt32LE(cpu, 4)
  return header
}

function universalHeader(cpus: number[]): Buffer {
  const header = Buffer.alloc(8 + cpus.length * 20)
  header.writeUInt32BE(0xcafebabe, 0)
  header.writeUInt32BE(cpus.length, 4)
  cpus.forEach((cpu, index) => header.writeUInt32BE(cpu, 8 + index * 20))
  return header
}

function peHeader(machine: number): Buffer {
  const header = Buffer.alloc(512)
  header.write('MZ', 0, 'latin1')
  header.writeUInt32LE(0x80, 0x3c)
  header.write('PE\0\0', 0x80, 'latin1')
  header.writeUInt16LE(machine, 0x84)
  return header
}

beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'binary-arch-test-'))
})

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true })
})

describe('binary architecture probe', () => {
  it('reads the machine from an ELF header', () => {
    expect(binaryArchitectures(writeBinary('elf-x64', elfHeader(0x3e)))).toEqual(['x64'])
    expect(binaryArchitectures(writeBinary('elf-arm64', elfHeader(0xb7)))).toEqual(['arm64'])
    expect(binaryArchitectures(writeBinary('elf-other', elfHeader(0x28)))).toEqual([])
  })

  it('reads Mach-O slices, including a universal binary', () => {
    expect(binaryArchitectures(writeBinary('macho-x64', machoHeader(0x01000007)))).toEqual(['x64'])
    expect(binaryArchitectures(writeBinary('macho-arm64', machoHeader(0x0100000c)))).toEqual(['arm64'])
    expect(binaryArchitectures(writeBinary('universal', universalHeader([0x01000007, 0x0100000c])))).toEqual([
      'x64',
      'arm64'
    ])
  })

  it('reads the machine from a PE header', () => {
    expect(binaryArchitectures(writeBinary('pe-x64', peHeader(0x8664)))).toEqual(['x64'])
    expect(binaryArchitectures(writeBinary('pe-arm64', peHeader(0xaa64)))).toEqual(['arm64'])
  })

  it('reports nothing for a file that is not a native binary', () => {
    const text = writeBinary('text', Buffer.from('onnxruntime_binding.node'))
    expect(binaryArchitectures(text)).toEqual([])
    expect(binaryArchitectures(text)).not.toContain(currentArch())
  })
})
