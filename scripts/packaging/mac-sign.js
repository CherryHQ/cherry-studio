const { signAsync } = require('@electron/osx-sign')
const path = require('node:path')

const buildDirectory = path.resolve(__dirname, '../..', 'build')

// Each hardened helper gets only what it needs, never Electron's relaxed inherited set.
const helperEntitlements = {
  'cherry-apple-calendar': path.join(buildDirectory, 'entitlements.apple-calendar.plist'),
  'cherry-system-speech': path.join(buildDirectory, 'entitlements.system-speech.plist')
}

function createOptionsForFile(appPath, originalOptionsForFile) {
  const entitlementsByPath = new Map(
    Object.entries(helperEntitlements).map(([name, entitlements]) => [
      path.join(appPath, 'Contents', 'Helpers', name),
      entitlements
    ])
  )

  return (filePath) => {
    const options = originalOptionsForFile?.(filePath)
    const entitlements = entitlementsByPath.get(filePath)
    if (!entitlements) return options

    return { ...options, entitlements }
  }
}

async function signMacApp(configuration, signer = signAsync) {
  await signer({
    ...configuration,
    optionsForFile: createOptionsForFile(configuration.app, configuration.optionsForFile)
  })
}

exports.createOptionsForFile = createOptionsForFile
exports.signMacApp = signMacApp
exports.default = async function (configuration) {
  await signMacApp(configuration)
}
