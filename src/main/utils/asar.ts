import { realpathSync } from 'node:fs'
import path from 'node:path'

import { app } from 'electron'

export function toAsarUnpackedPath(filePath: string): string {
  if (!app.isPackaged) {
    return filePath
  }

  let appPath = app.getAppPath()
  if (!appPath.endsWith('.asar')) {
    return filePath
  }

  const isInArchive = (archive: string) => filePath === archive || filePath.startsWith(`${archive}${path.sep}`)
  if (!isInArchive(appPath)) {
    // Module resolution can follow a directory junction while Electron keeps the launch path.
    try {
      appPath = realpathSync(appPath)
    } catch {
      return filePath
    }

    if (!isInArchive(appPath)) {
      return filePath
    }
  }

  return path.join(`${appPath}.unpacked`, path.relative(appPath, filePath))
}
