const { execSync } = require('child_process')
const { createHash } = require('crypto')
const { copyFile, mkdir, open, readFile, rename, stat } = require('fs/promises')
const { extname, join } = require('path')

const DEFAULT_TIMESTAMP_URLS = [
  'http://timestamp.digicert.com',
  'http://timestamp.sectigo.com',
  'http://timestamp.globalsign.com/tsa/r6advanced1',
  'http://timestamp.globalsign.com/tsa/r45standard'
]

const MAX_SIGN_ATTEMPTS_PER_TIMESTAMP = 3
const SIGN_RETRY_DELAYS_MS = [5000, 10000]

async function shouldSignFile(file) {
  const extension = extname(file).toLowerCase()
  const isNativeLibrary = ['.node', '.dll', '.so', '.dylib'].includes(extension)
  // Installer containers (e.g. MSI/AppX) use SignTool's own format validation.
  if (!isNativeLibrary && extension !== '.exe') return true

  const handle = await open(file, 'r')
  try {
    const header = Buffer.alloc(64)
    const { bytesRead } = await handle.read(header, 0, header.length, 0)
    if (bytesRead !== header.length) throw new Error(`Truncated native binary: ${file}`)

    const { fileTypeFromBuffer } = await import('file-type')
    const format = (await fileTypeFromBuffer(header))?.ext
    if (format === 'elf' || format === 'macho') {
      if (isNativeLibrary && file.split(/[\\/]/).includes('node_modules')) {
        console.log(`Skipping Windows signing for ${format} dependency: ${file}`)
        return false
      }
      throw new Error(`Expected a Windows PE binary, found ${format}: ${file}`)
    }

    const peOffset = header.readUInt32LE(0x3c)
    const { size } = await handle.stat()
    if (format === 'exe' && peOffset >= 64 && peOffset <= size - 24) {
      const peHeader = Buffer.alloc(24)
      await handle.read(peHeader, 0, peHeader.length, peOffset)
      if (peHeader.readUInt32LE(0) === 0x00004550) return true
    }
    throw new Error(`Invalid or unsupported Windows PE binary: ${file}`)
  } finally {
    await handle.close()
  }
}

function getTimestampUrls() {
  const configuredUrls = process.env.WIN_SIGN_TIMESTAMP_URLS?.split(',')
    .map((url) => url.trim())
    .filter(Boolean)

  return configuredUrls?.length ? configuredUrls : DEFAULT_TIMESTAMP_URLS
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function signFile({ certPath, csp, keyContainer, path, timestampUrl }) {
  const signCommand = `signtool sign /tr "${timestampUrl}" /td sha256 /fd sha256 /v /f "${certPath}" /csp "${csp}" /k "${keyContainer}" "${path}"`
  execSync(signCommand, { stdio: 'inherit' })
}

function signFileWithRetry(options) {
  const timestampUrls = getTimestampUrls()
  let lastError

  for (const timestampUrl of timestampUrls) {
    for (let attempt = 1; attempt <= MAX_SIGN_ATTEMPTS_PER_TIMESTAMP; attempt++) {
      try {
        console.log(
          `Signing attempt ${attempt}/${MAX_SIGN_ATTEMPTS_PER_TIMESTAMP} with timestamp server: ${timestampUrl}`
        )
        signFile({ ...options, timestampUrl })
        return
      } catch (error) {
        lastError = error

        if (attempt < MAX_SIGN_ATTEMPTS_PER_TIMESTAMP) {
          const delayMs = SIGN_RETRY_DELAYS_MS[attempt - 1] ?? SIGN_RETRY_DELAYS_MS[SIGN_RETRY_DELAYS_MS.length - 1]
          console.warn(`Code signing attempt failed. Retrying in ${delayMs / 1000}s...`)
          sleep(delayMs)
        } else {
          console.warn(`Code signing failed after ${MAX_SIGN_ATTEMPTS_PER_TIMESTAMP} attempts using: ${timestampUrl}`)
        }
      }
    }
  }

  throw lastError
}

const CACHEABLE_SIGN_EXTENSIONS = new Set(['.node', '.dll', '.exe'])
const UPSTREAM_SIGNED_SKIP_EXTENSIONS = new Set(['.exe', '.dll'])

async function hasEmbeddedPeSignature(filePath) {
  const handle = await open(filePath, 'r')
  try {
    const header = Buffer.alloc(64)
    const { bytesRead } = await handle.read(header, 0, header.length, 0)
    if (bytesRead !== header.length) return false

    const { size } = await handle.stat()
    const peOffset = header.readUInt32LE(0x3c)
    if (peOffset < 64 || peOffset > size - 24) return false

    const peHeader = Buffer.alloc(24)
    const { bytesRead: peBytesRead } = await handle.read(peHeader, 0, peHeader.length, peOffset)
    if (peBytesRead !== peHeader.length || peHeader.readUInt32LE(0) !== 0x00004550) return false

    const sizeOfOptionalHeader = peHeader.readUInt16LE(20)
    const optOffset = peOffset + 24
    if (sizeOfOptionalHeader < 136 || optOffset + 2 > size) return false

    const optHeader = Buffer.alloc(Math.min(sizeOfOptionalHeader, 152))
    const { bytesRead: optBytesRead } = await handle.read(optHeader, 0, optHeader.length, optOffset)
    if (optBytesRead < 2) return false

    const magic = optHeader.readUInt16LE(0)
    const offsets =
      magic === 0x010b
        ? { numRvaOffset: 92, secDirOffset: 128, requiredSize: 136 }
        : magic === 0x020b
          ? { numRvaOffset: 108, secDirOffset: 144, requiredSize: 152 }
          : null
    if (!offsets || optBytesRead < offsets.requiredSize) return false
    if (optHeader.readUInt32LE(offsets.numRvaOffset) <= 4) return false

    // IMAGE_DIRECTORY_ENTRY_SECURITY stores a file offset (not an RVA) and byte size.
    const securityOffset = optHeader.readUInt32LE(offsets.secDirOffset)
    const securitySize = optHeader.readUInt32LE(offsets.secDirOffset + 4)
    return securityOffset > 0 && securitySize > 0 && securityOffset + securitySize <= size
  } finally {
    await handle.close()
  }
}

async function hasValidUpstreamSignature(filePath) {
  if (!UPSTREAM_SIGNED_SKIP_EXTENSIONS.has(extname(filePath).toLowerCase())) return false
  if (!filePath.split(/[\\/]/).includes('node_modules')) return false
  if (!(await hasEmbeddedPeSignature(filePath))) return false

  try {
    // Verify trust locally via Windows Authenticode policy instead of trusting raw PE flags.
    execSync(`signtool verify /pa /q "${filePath}"`, { stdio: 'pipe' })
    return true
  } catch {
    console.warn(`Existing Authenticode signature is untrusted or invalid, re-signing: ${filePath}`)
    return false
  }
}

async function getSignedBinaryCachePath({ filePath, certPath, csp, keyContainer }) {
  const cacheDir = process.env.CHERRY_WIN_SIGN_CACHE_DIR?.trim()
  if (!cacheDir) return null
  const extension = extname(filePath).toLowerCase()
  if (!CACHEABLE_SIGN_EXTENSIONS.has(extension)) return null
  if (!filePath.split(/[\\/]/).includes('node_modules')) return null
  const content = await readFile(filePath)
  const key = createHash('sha256')
    .update(content)
    .update('\0')
    .update(certPath)
    .update('\0')
    .update(csp)
    .update('\0')
    .update(keyContainer)
    .update('\0sha256')
    .digest('hex')
  return join(cacheDir, `${key}${extension}`)
}

exports.default = async function (configuration) {
  if (process.env.WIN_SIGN) {
    const { path } = configuration
    if (configuration.path) {
      try {
        if (!(await shouldSignFile(path))) return

        const certPath = process.env.CHERRY_CERT_PATH
        const keyContainer = process.env.CHERRY_CERT_KEY
        const csp = process.env.CHERRY_CERT_CSP

        if (!certPath || !keyContainer || !csp) {
          throw new Error('CHERRY_CERT_PATH, CHERRY_CERT_KEY or CHERRY_CERT_CSP is not set')
        }

        if (await hasValidUpstreamSignature(path)) {
          console.log('Skipping Windows signing for already-signed dependency:', path)
          return
        }

        const cachedPath = await getSignedBinaryCachePath({ filePath: path, certPath, csp, keyContainer })
        if (cachedPath) {
          const cachedStat = await stat(cachedPath).catch(() => null)
          if (cachedStat && cachedStat.size > 0) {
            console.log('Restoring cached Windows signature for:', path)
            await copyFile(cachedPath, path)
            return
          }
        }

        console.log('Start code signing...')
        console.log('Signing file:', path)
        signFileWithRetry({ certPath, csp, keyContainer, path })
        if (cachedPath) {
          await mkdir(process.env.CHERRY_WIN_SIGN_CACHE_DIR.trim(), { recursive: true })
          const tempPath = `${cachedPath}.tmp.${process.pid}`
          await copyFile(path, tempPath)
          await rename(tempPath, cachedPath)
        }
        console.log('Code signing completed')
      } catch (error) {
        console.error('Code signing failed:', error)
        throw error
      }
    }
  }
}
