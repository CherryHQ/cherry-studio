const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const WIN8_PLUS_DLLS = new Set([
  'api-ms-win-core-synch-l1-2-0.dll',
  'bcryptprimitives.dll',
  'd3d12.dll',
  'directml.dll',
  'combase.dll',
  'roapi.dll',
  'icu.dll',
  'icuin.dll',
  'icuuc.dll'
])

const WIN8_PLUS_FUNCTIONS = new Set([
  'WaitOnAddress',
  'WakeByAddressSingle',
  'WakeByAddressAll',
  'GetSystemTimePreciseAsFileTime',
  'GetCurrentThreadStackLimits',
  'CreatePseudoConsole',
  'ResizePseudoConsole',
  'ClosePseudoConsole',
  'ProcessPrng',
  'CreateFile2',
  'CopyFile2',
  'AddDllDirectory',
  'SetDefaultDllDirectories',
  'RoInitialize',
  'RoGetActivationFactory',
  'SetProcessDpiAwareness',
  'SetProcessDpiAwarenessContext',
  'GetDpiForWindow',
  'GetDpiForSystem',
  'GetDpiForMonitor'
])

const MACHO_MAGICS = new Set([0xcffaedfe, 0xcefaedfe, 0xcafebabe, 0xbebafeca, 0xfeedfacf, 0xfeedface])
const MAC12_ALLOWED_MINOS_BASENAMES = new Set(['cherry-system-speech'])
const WIN_BINARY_EXTENSIONS = new Set(['.node', '.dll', '.exe'])

function readAsciiString(buffer, offset) {
  if (offset === null || offset < 0 || offset >= buffer.length) return ''
  const end = buffer.indexOf(0, offset)
  if (end === -1) return buffer.toString('ascii', offset)
  return buffer.toString('ascii', offset, end)
}

function rvaToFileOffset(sections, rva) {
  for (const section of sections) {
    if (rva >= section.virtualAddress && rva < section.virtualAddress + section.size) {
      return section.rawOffset + (rva - section.virtualAddress)
    }
  }
  return null
}

/** Detect embedded Go 1.21+ toolchain markers that drop Windows 7 runtime support. */
function detectModernGoVersion(buffer) {
  const ascii = buffer.toString('latin1')
  const matches = ascii.matchAll(/\bgo1\.(\d+)(?:\.\d+)?\b/g)
  for (const match of matches) {
    const minor = Number.parseInt(match[1], 10)
    if (Number.isInteger(minor) && minor >= 21) {
      return match[0]
    }
  }
  return null
}

/**
 * Inspect a Windows PE32/PE32+ buffer for Win8+ DLLs/functions and Go 1.21+ runtimes.
 * Returns null if the buffer is not a PE image.
 */
function inspectPeBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 0x100 || buffer.readUInt16LE(0) !== 0x5a4d) {
    return null
  }
  const peOffset = buffer.readUInt32LE(0x3c)
  if (peOffset + 24 > buffer.length || buffer.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') {
    return null
  }

  const numberOfSections = buffer.readUInt16LE(peOffset + 6)
  const optionalHeaderSize = buffer.readUInt16LE(peOffset + 20)
  const optionalOffset = peOffset + 24
  if (optionalOffset + optionalHeaderSize > buffer.length) return null

  const magic = buffer.readUInt16LE(optionalOffset)
  if (magic !== 0x10b && magic !== 0x20b) return null
  const isPe64 = magic === 0x20b

  const osMajor = buffer.readUInt16LE(optionalOffset + 40)
  const osMinor = buffer.readUInt16LE(optionalOffset + 42)
  const subsystemMajor = buffer.readUInt16LE(optionalOffset + 48)
  const subsystemMinor = buffer.readUInt16LE(optionalOffset + 50)

  const dataDirectoryOffset = optionalOffset + (isPe64 ? 112 : 96)
  const importRva = dataDirectoryOffset + 12 <= buffer.length ? buffer.readUInt32LE(dataDirectoryOffset + 8) : 0

  const sectionTableOffset = optionalOffset + optionalHeaderSize
  const sections = []
  for (let index = 0; index < numberOfSections; index += 1) {
    const entryOffset = sectionTableOffset + index * 40
    if (entryOffset + 40 > buffer.length) break
    const virtualSize = buffer.readUInt32LE(entryOffset + 8)
    const virtualAddress = buffer.readUInt32LE(entryOffset + 12)
    const sizeOfRawData = buffer.readUInt32LE(entryOffset + 16)
    const pointerToRawData = buffer.readUInt32LE(entryOffset + 20)
    sections.push({
      virtualAddress,
      size: Math.max(virtualSize, sizeOfRawData),
      rawOffset: pointerToRawData
    })
  }

  const imports = new Map()
  if (importRva !== 0) {
    let descriptorOffset = rvaToFileOffset(sections, importRva)
    while (descriptorOffset !== null && descriptorOffset + 20 <= buffer.length) {
      const originalFirstThunk = buffer.readUInt32LE(descriptorOffset)
      const nameRva = buffer.readUInt32LE(descriptorOffset + 12)
      const firstThunk = buffer.readUInt32LE(descriptorOffset + 16)
      if (originalFirstThunk === 0 && nameRva === 0) break

      const dllName = readAsciiString(buffer, rvaToFileOffset(sections, nameRva))
      const functions = []
      const thunkRva = originalFirstThunk || firstThunk
      let thunkOffset = rvaToFileOffset(sections, thunkRva)
      const step = isPe64 ? 8 : 4

      while (thunkOffset !== null && thunkOffset + step <= buffer.length) {
        if (isPe64) {
          const entry = buffer.readBigUInt64LE(thunkOffset)
          if (entry === 0n) break
          const isOrdinal = (entry & (1n << 63n)) !== 0n
          if (!isOrdinal) {
            const nameOffset = rvaToFileOffset(sections, Number(entry & 0x7fffffffn))
            if (nameOffset !== null && nameOffset + 2 < buffer.length) {
              functions.push(readAsciiString(buffer, nameOffset + 2))
            }
          }
        } else {
          const entry = buffer.readUInt32LE(thunkOffset)
          if (entry === 0) break
          const isOrdinal = (entry & 0x80000000) !== 0
          if (!isOrdinal) {
            const nameOffset = rvaToFileOffset(sections, entry & 0x7fffffff)
            if (nameOffset !== null && nameOffset + 2 < buffer.length) {
              functions.push(readAsciiString(buffer, nameOffset + 2))
            }
          }
        }
        thunkOffset += step
      }

      if (dllName) imports.set(dllName, functions)
      descriptorOffset += 20
    }
  }

  const dlls = [...imports.keys()].sort()
  const badDlls = dlls.filter((dll) => {
    const lower = dll.toLowerCase()
    return WIN8_PLUS_DLLS.has(lower) || lower.startsWith('api-ms-win-core-winrt-')
  })
  const badFunctions = []
  for (const [dll, fns] of imports.entries()) {
    for (const fn of fns) {
      if (WIN8_PLUS_FUNCTIONS.has(fn)) badFunctions.push(`${dll}!${fn}`)
    }
  }

  return {
    osVersion: `${osMajor}.${osMinor}`,
    subsystemVersion: `${subsystemMajor}.${subsystemMinor}`,
    dlls,
    badDlls,
    badFunctions,
    goVersion: detectModernGoVersion(buffer)
  }
}

/** Parse minos / min-macosx version strings from `otool -l` output. */
function parseMachOBuildVersion(otoolOutput) {
  const versions = []
  const lines = String(otoolOutput).split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim()
    if (trimmed.startsWith('cmd LC_BUILD_VERSION')) {
      const slice = lines.slice(index, index + 8).join('\n')
      const match = /\bminos\s+(\d+(?:\.\d+)+)/.exec(slice)
      if (match) versions.push(match[1])
    } else if (trimmed.startsWith('cmd LC_VERSION_MIN_MACOSX')) {
      const slice = lines.slice(index, index + 6).join('\n')
      const match = /\bversion\s+(\d+(?:\.\d+)+)/.exec(slice)
      if (match) versions.push(match[1])
    }
  }
  return versions
}

function isVersionAtMost(version, maxMajor, maxMinor) {
  const [majorStr, minorStr = '0'] = version.split('.')
  const major = Number.parseInt(majorStr, 10)
  const minor = Number.parseInt(minorStr, 10)
  if (!Number.isInteger(major) || !Number.isInteger(minor)) return false
  return major < maxMajor || (major === maxMajor && minor <= maxMinor)
}

function collectFiles(roots) {
  const files = []
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue
    const stack = [root]
    while (stack.length > 0) {
      const current = stack.pop()
      let entries
      try {
        entries = fs.readdirSync(current, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const fullPath = path.join(current, entry.name)
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          stack.push(fullPath)
        } else if (entry.isFile()) {
          files.push(fullPath)
        }
      }
    }
  }
  return files.sort()
}

function hasMachOMagic(filePath) {
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const header = Buffer.alloc(4)
    const bytesRead = fs.readSync(fd, header, 0, 4, 0)
    if (bytesRead < 4) return false
    return MACHO_MAGICS.has(header.readUInt32BE(0)) || MACHO_MAGICS.has(header.readUInt32LE(0))
  } catch {
    return false
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/**
 * Verify packaged binaries against Windows 7 or macOS 12 ABI requirements.
 * Throws if any packaged native dependency introduces incompatible OS symbols or minos.
 */
function verifyLegacyBinaryAbi({
  appOutDir,
  platform,
  arch,
  legacyTarget,
  resourcesDir,
  execFileSyncFn = execFileSync
}) {
  if (!legacyTarget) return { checkedFiles: 0, violations: [] }

  const resDir = resourcesDir ?? path.join(appOutDir, 'resources')
  const scanRoots = [path.join(resDir, 'app.asar.unpacked'), path.join(resDir, 'binaries')]
  const violations = []
  let checkedFiles = 0

  if (legacyTarget === 'win7' && platform === 'win32') {
    for (const filePath of collectFiles(scanRoots)) {
      if (!WIN_BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase())) continue
      const report = inspectPeBuffer(fs.readFileSync(filePath))
      if (!report) continue
      checkedFiles += 1
      const reasons = []
      if (report.badDlls.length > 0) reasons.push(`bad DLLs: ${report.badDlls.join(', ')}`)
      if (report.badFunctions.length > 0) reasons.push(`bad imports: ${report.badFunctions.join(', ')}`)
      if (report.goVersion) reasons.push(`modern Go runtime: ${report.goVersion}`)
      if (reasons.length > 0) {
        violations.push(`${path.relative(resDir, filePath)}: ${reasons.join('; ')}`)
      }
    }
  } else if (legacyTarget === 'mac12' && platform === 'darwin') {
    const expectedArch = arch === 'x64' ? 'x86_64' : arch
    for (const filePath of collectFiles(scanRoots)) {
      if (filePath.endsWith('.class') || !hasMachOMagic(filePath)) continue
      let archOutput
      try {
        archOutput = execFileSyncFn('lipo', ['-archs', filePath], { encoding: 'utf8' }).trim()
      } catch {
        continue
      }
      checkedFiles += 1
      const reasons = []
      const presentArches = archOutput.split(/\s+/).filter(Boolean)
      if (!presentArches.includes(expectedArch)) {
        reasons.push(`arch mismatch (expected ${expectedArch}, found ${presentArches.join(', ') || 'none'})`)
      }
      if (!MAC12_ALLOWED_MINOS_BASENAMES.has(path.basename(filePath))) {
        const otoolOutput = execFileSyncFn('otool', ['-l', filePath], { encoding: 'utf8' })
        const minosVersions = parseMachOBuildVersion(otoolOutput)
        const tooNew = minosVersions.filter((version) => !isVersionAtMost(version, 12, 0))
        if (tooNew.length > 0) {
          reasons.push(`minos ${tooNew.join(', ')} > 12.0`)
        }
      }
      if (reasons.length > 0) {
        violations.push(`${path.relative(resDir, filePath)}: ${reasons.join('; ')}`)
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(`Legacy ${legacyTarget} ABI verification failed:\n${violations.join('\n')}`)
  }
  return { checkedFiles, violations }
}

module.exports = {
  MAC12_ALLOWED_MINOS_BASENAMES,
  WIN8_PLUS_DLLS,
  WIN8_PLUS_FUNCTIONS,
  inspectPeBuffer,
  parseMachOBuildVersion,
  verifyLegacyBinaryAbi
}
