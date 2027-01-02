import path from 'node:path'
import { promisify } from 'node:util'

import { isDarwinX64, isLinux, isMac, isWin } from '@main/core/platform'
import { isPathInside, isSameOrInside, read } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { AsyncInitializer } from '@shared/utils/async'

import { IncompleteDiscovery } from './types'

interface Mount {
  point: string
  isLocal: boolean
}

export interface LocalVolume {
  contains: (target: string) => boolean
  online?: (target: string) => Promise<boolean>
}

const LOCAL_FILESYSTEMS = new Set([
  'ext2',
  'ext3',
  'ext4',
  'xfs',
  'btrfs',
  'f2fs',
  'zfs',
  'exfat',
  'vfat',
  'ntfs3',
  'tmpfs'
])

export function linuxMounts(table: string): Mount[] {
  return table
    .trimEnd()
    .split('\n')
    .map((row) => {
      const [left, right] = row.split(' - ')
      const point = left.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
      if (!point?.startsWith('/') || !right) throw new IncompleteDiscovery()
      return { point, isLocal: LOCAL_FILESYSTEMS.has(right.split(' ')[0]) }
    })
}

export function mountedVolume(root: string, mounts: Mount[]): LocalVolume | null {
  const ancestors = mounts.filter(({ point }) => isSameOrInside(root, point))
  if (!ancestors.length || ancestors.some(({ point, isLocal }) => !isLocal || !isPathInside(root, point))) return null
  // Even a bind mount on the same device may expose a different tree inside the authorized root.
  const nested = mounts.filter(({ point }) => isPathInside(point, root))
  return { contains: (target) => !nested.some(({ point }) => isSameOrInside(target, point)) }
}

export function isOnlineWindowsEntry(flags: number): boolean {
  // REPARSE_POINT, OFFLINE, RECALL_ON_OPEN and RECALL_ON_DATA_ACCESS include cloud placeholders.
  return !(flags & (0x400 | 0x1000 | 0x40000 | 0x400000))
}

class WorkspaceIconVolumeService {
  private readonly windowsApi = new AsyncInitializer(async () => {
    const { default: koffi } = await import('koffi')
    const kernel = koffi.load('kernel32.dll')
    return {
      device: promisify(kernel.func('__stdcall', 'QueryDosDeviceW', 'uint', ['str16', 'void *', 'uint']).async),
      attributes: promisify(kernel.func('__stdcall', 'GetFileAttributesW', 'uint', ['str16']).async)
    }
  })

  private async windowsVolume(root: string): Promise<LocalVolume | null> {
    const api = await this.windowsApi.get()
    const device = Buffer.alloc(2048)
    if (!(await api.device(root.slice(0, 2), device, device.length / 2))) return null
    // Look up the DOS mapping without opening the drive. Mapped shares and SUBST paths are not disk volumes.
    if (!/^\\Device\\HarddiskVolume\d+$/i.test(device.toString('utf16le').split('\0')[0])) return null
    return {
      contains: () => true,
      async online(target) {
        const flags = Number(await api.attributes(path.toNamespacedPath(target)))
        if (flags === 0xffffffff) throw new IncompleteDiscovery()
        return isOnlineWindowsEntry(flags)
      }
    }
  }

  private readonly darwinApi = new AsyncInitializer(async () => {
    const { default: koffi } = await import('koffi')
    const name = isDarwinX64 ? 'getfsstat$INODE64' : 'getfsstat'
    return promisify(koffi.load('/usr/lib/libSystem.B.dylib').func(name, 'int', ['void *', 'int', 'int']).async)
  })

  private async darwinMounts(): Promise<Mount[]> {
    const getfsstat = await this.darwinApi.get()
    // Darwin sys/mount.h, 64-bit struct statfs. MNT_NOWAIT returns cached mount information.
    const size = 2168
    const nowait = 2
    const count = Number(await getfsstat(null, 0, nowait))
    if (count <= 0 || count > 4096) throw new IncompleteDiscovery()
    const bytes = Buffer.alloc((count + 1) * size)
    const used = Number(await getfsstat(bytes, bytes.length, nowait))
    if (used <= 0 || used > count) throw new IncompleteDiscovery()
    return Array.from({ length: used }, (_, i) => {
      const start = i * size
      const point = bytes.toString('utf8', start + 88, start + 88 + 1024).split('\0')[0]
      if (!point.startsWith('/')) throw new IncompleteDiscovery()
      return { point, isLocal: Boolean(bytes.readUInt32LE(start + 64) & 0x1000) } // MNT_LOCAL
    })
  }

  async inspect(root: string): Promise<LocalVolume | null> {
    if (isWin) return this.windowsVolume(root)
    // Query this process’s live mount namespace, including any per-process bind mounts.
    const mounts = isLinux
      ? linuxMounts(await read(AbsoluteFilePathSchema.parse(`/proc/${process.pid}/mountinfo`)))
      : isMac
        ? await this.darwinMounts()
        : []
    return mountedVolume(root, mounts)
  }
}

export const workspaceIconVolumeService = new WorkspaceIconVolumeService()
