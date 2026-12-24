import { afterEach, expect, it, vi } from 'vitest'

const { execFile, readdir, readlink } = vi.hoisted(() => ({
  execFile: vi.fn(),
  readdir: vi.fn(),
  readlink: vi.fn()
}))

vi.mock('node:child_process', () => ({ execFile }))
vi.mock('node:fs/promises', () => ({ readdir, readlink }))

const originalPlatform = process.platform
const originalArch = process.arch

/** Detection is read once per run, so each case loads its own module on its own platform. */
async function readNpuOn(platform: NodeJS.Platform, arch: string = 'x64') {
  Object.defineProperty(process, 'platform', { value: platform })
  Object.defineProperty(process, 'arch', { value: arch })
  vi.resetModules()
  return (await import('../npuDetection')).readNpuName()
}

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform })
  Object.defineProperty(process, 'arch', { value: originalArch })
  vi.clearAllMocks()
})

it('names the Neural Engine on Apple silicon and nothing on an Intel Mac', async () => {
  expect(await readNpuOn('darwin', 'arm64')).toBe('Apple Neural Engine')
  expect(await readNpuOn('darwin', 'x64')).toBeUndefined()
})

it('reads the Windows compute accelerator the vendor driver registers', async () => {
  execFile.mockImplementation((_file, _args, _options, callback) =>
    callback(null, { stdout: 'NPU Compute Accelerator Device\r\n', stderr: '' })
  )
  expect(await readNpuOn('win32')).toBe('NPU Compute Accelerator Device')
})

it('reports no NPU on Windows when no compute accelerator is registered or the query fails', async () => {
  execFile.mockImplementation((_file, _args, _options, callback) => callback(null, { stdout: '', stderr: '' }))
  expect(await readNpuOn('win32')).toBeUndefined()
  execFile.mockImplementation((_file, _args, _options, callback) => callback(new Error('powershell missing')))
  expect(await readNpuOn('win32')).toBeUndefined()
})

it('recognizes Linux NPU accel drivers and ignores other accel devices', async () => {
  readdir.mockResolvedValue(['accel0', 'accel1'])
  readlink.mockImplementation(async (link: string) =>
    link.includes('accel0') ? '../../bus/pci/drivers/habanalabs' : '../../bus/pci/drivers/amdxdna'
  )
  expect(await readNpuOn('linux')).toBe('AMD XDNA NPU')

  readdir.mockResolvedValue(['accel0'])
  readlink.mockResolvedValue('../../bus/pci/drivers/habanalabs')
  expect(await readNpuOn('linux')).toBeUndefined()
})
