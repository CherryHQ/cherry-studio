import { open, rename } from 'node:fs/promises'
import { dirname, toNamespacedPath } from 'node:path'
import { promisify } from 'node:util'

const windows = process.platform === 'win32'
const MOVEFILE_REPLACE_EXISTING = 0x1
const MOVEFILE_WRITE_THROUGH = 0x8

/** Publish a flushed file in the same directory before advancing the reset. */
export async function moveIdentityFile(from: string, to: string): Promise<void> {
  if (windows) {
    // Node's Windows rename omits MOVEFILE_WRITE_THROUGH and cannot fsync a directory.
    const { default: koffi } = await import('koffi')
    const move = koffi.load('kernel32.dll').func('__stdcall', 'MoveFileExW', 'int', ['str16', 'str16', 'uint'])
    const ok = await promisify(move.async)(
      toNamespacedPath(from),
      toNamespacedPath(to),
      MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH
    )
    if (!ok) throw new Error('Cannot durably publish the desktop identity file')
    return
  }
  await rename(from, to)
  await syncIdentityDirectory(to)
}

export async function syncIdentityDirectory(file: string): Promise<void> {
  if (windows) return
  const directory = await open(dirname(file), 'r')
  try {
    await directory.sync()
  } finally {
    await directory.close()
  }
}
