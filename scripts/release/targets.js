const targets = [
  { platform: 'windows', os: 'windows-latest', arch: 'all' },
  { platform: 'mac', os: 'macos-latest', arch: 'x64' },
  { platform: 'mac', os: 'macos-latest', arch: 'arm64' },
  { platform: 'linux', os: 'ubuntu-latest', arch: 'x64' },
  { platform: 'linux', os: 'ubuntu-latest', arch: 'arm64' }
]

function getReleaseTargets(platform) {
  if (!['all', 'windows', 'mac', 'linux'].includes(platform))
    throw new Error(`Unsupported release platform: ${platform}`)
  return targets.filter((target) => platform === 'all' || target.platform === platform)
}

function getPreviewTargets(platform) {
  return getReleaseTargets(platform).flatMap((target) =>
    target.platform === 'windows' && target.arch === 'all'
      ? [
          { ...target, arch: 'x64' },
          { ...target, arch: 'arm64' }
        ]
      : [target]
  )
}

if (require.main === module) {
  const [platform, mode] = process.argv.slice(2)
  const selected = mode === '--preview' ? getPreviewTargets(platform) : getReleaseTargets(platform)
  process.stdout.write(JSON.stringify(selected))
}

module.exports = { getReleaseTargets, getPreviewTargets }
