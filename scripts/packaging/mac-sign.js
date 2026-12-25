const { signAsync } = require('@electron/osx-sign')
const path = require('node:path')

const helperEntitlements = path.resolve(__dirname, '../..', 'build', 'entitlements.system-speech.plist')

// Match electron-builder's built-in osx-sign retry, which custom signers bypass.
const SIGN_RETRIES = 3
const SIGN_RETRY_INTERVAL_MS = 5000
const SIGN_RETRY_BACKOFF_MS = 5000

function createOptionsForFile(appPath, originalOptionsForFile) {
  const helperPaths = new Set([
    path.join(appPath, 'Contents', 'Helpers', 'cherry-system-speech'),
    path.join(appPath, 'Contents', 'Helpers', 'cherry-inference-metrics')
  ])

  return (filePath) => {
    const options = originalOptionsForFile?.(filePath)
    if (!helperPaths.has(filePath)) return options

    return { ...options, entitlements: helperEntitlements }
  }
}

function isTimestampFailure(error) {
  return /timestamp/i.test(error instanceof Error ? error.message : String(error))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function signMacApp(configuration, signer = signAsync, wait = sleep) {
  const options = {
    ...configuration,
    optionsForFile: createOptionsForFile(configuration.app, configuration.optionsForFile)
  }

  for (let attempt = 0; ; attempt++) {
    try {
      await signer(options)
      return
    } catch (error) {
      if (!isTimestampFailure(error) || attempt >= SIGN_RETRIES) throw error

      const delayMs = SIGN_RETRY_INTERVAL_MS + SIGN_RETRY_BACKOFF_MS * attempt
      console.warn(
        `macOS signing hit a timestamp failure; retrying in ${delayMs / 1000}s (retry ${attempt + 1}/${SIGN_RETRIES})`
      )
      await wait(delayMs)
    }
  }
}

exports.createOptionsForFile = createOptionsForFile
exports.signMacApp = signMacApp
exports.default = async function (configuration) {
  await signMacApp(configuration)
}
