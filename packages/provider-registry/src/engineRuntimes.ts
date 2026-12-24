const ryzenVersion = '0.1.2'
const ryzenRuntimes = [
  {
    target: 'linux-x64',
    sizeBytes: 110174099,
    sha256: '5dec97eb676226f5d2a73c30bc7287c6dba383eaa013f7d0fd1a945b913d72b0'
  },
  {
    target: 'win32-x64',
    sizeBytes: 70387649,
    sha256: '0f1774a275e612239d773f599efe11ada75ce3214e69e69ffe9a8d46b5696a17'
  }
]

export const engineRuntimes = ryzenRuntimes.map((runtime) => ({
  engine: 'ryzen-hybrid-bridge',
  ...runtime,
  version: ryzenVersion,
  url: `https://github.com/lianshuang-photo/ryzen-hybrid-bridge/releases/download/v${ryzenVersion}/ryzen-hybrid-bridge-${runtime.target}.tgz`
}))
