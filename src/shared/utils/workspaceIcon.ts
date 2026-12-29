import { MB } from '@shared/utils/constants'
import { resolveWindowsRelativeSegments } from '@shared/utils/file'

export const WORKSPACE_ICON_BATCH_SIZE = 16
export const WORKSPACE_ICON_MAX_IMAGE_BYTES = 4 * MB
export const WORKSPACE_ICON_MAX_PIXELS = 16_000_000
export const WORKSPACE_ICON_EDGE = 64
// Draft previews use the browser's still-image decoder. Project-only formats are rasterized by the host.
export const WORKSPACE_ICON_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp'] as const
const DISCOVERY_EXTENSIONS = [...WORKSPACE_ICON_EXTENSIONS, 'svg', 'ico', 'icns'] as const

export function isIconPathSegment(name: string): boolean {
  // Electron treats .asar paths as virtual directories, bypassing ordinary filesystem semantics.
  return (
    resolveWindowsRelativeSegments(name)?.[0] === name &&
    !/^(\.git|conin\$|conout\$)$/i.test(name) &&
    !/\.asar$/i.test(name)
  )
}

/** Classify the extension only. The decoder must still verify the actual format. */
export function iconFormat(path: string, mode: 'project' | 'bitmap' = 'project') {
  const dot = path.lastIndexOf('.')
  if (dot <= path.lastIndexOf('/') + 1) return undefined
  const ext = path.slice(dot + 1).toLowerCase()
  const extensions = mode === 'bitmap' ? WORKSPACE_ICON_EXTENSIONS : DISCOVERY_EXTENSIONS
  const supported = extensions.find((candidate) => candidate === ext)
  return supported === 'jpg' ? 'jpeg' : supported
}

/** A Composer source is the manifest in a named bundle, never an arbitrary JSON file. */
export function isIconComposerPath(path: string): boolean {
  return /(?:^|\/)[^/]+\.icon\/icon\.json$/i.test(path)
}

/** A portable, slash-separated file path relative to a local project. */
export function isWorkspaceIconPath(path: string): boolean {
  return (!!iconFormat(path) || isIconComposerPath(path)) && path.split('/').every(isIconPathSegment)
}
