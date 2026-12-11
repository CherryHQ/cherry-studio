import { ipcApi } from '@renderer/ipc'
import type { FileMetadata } from '@renderer/types/file'
import type { FileEntry } from '@shared/data/types/file'

/**
 * Adapt a v2 `FileEntry` into the v1 `FileMetadata` the painting state +
 * Artboard renderer still consume. The physical path comes from a separate
 * `getPhysicalPath` IPC; call sites batch their lookups in `Promise.all`.
 *
 * Used by:
 *   - `generatePainting` (direct generation result)
 *   - `runPainting.resolvePaintingFiles` (base64 branch)
 *   - `downloadImages` (url branch)
 *   - `recordToPaintingData` (history hydration)
 *
 * TODO(#15353): Delete this whole module once the `cherrystudio://file/internal/{uuid}`
 * custom protocol scheme lands. Paintings should consume `FileEntry` directly
 * and the Artboard should set `<img src={`cherrystudio://file/internal/${id}.${ext}`}>`
 * — no more v1 `FileMetadata` shape, no `getPhysicalPath` round-trip.
 */
export async function fileEntryToMetadata(entry: FileEntry): Promise<FileMetadata> {
  const path = await ipcApi.request('file.get_physical_path', { id: entry.id })
  const dottedExt = entry.ext ? `.${entry.ext}` : ''
  // Preserve the legacy `FileMetadata.name` on-disk filename shape while
  // paintings still carry FileMetadata. Rendering now uses the main-resolved
  // `path` below; `entry.name` (the user-facing display name like "Pasted
  // 2026-05-27") goes into `origin_name`, which is where the UI looks for the
  // human label.
  const onDiskName = `${entry.id}${dottedExt}`
  const displayName = `${entry.name}${dottedExt}`
  // `size` only exists on the internal variant; external entries never carry
  // size in v2 (live values come from `getMetadata` on demand). Paintings
  // always create internal entries via `source: 'base64' | 'url'`, but
  // hydration from history may resolve a migrated external row, so handle
  // both branches.
  const size = entry.origin === 'internal' ? entry.size : 0
  return {
    id: entry.id,
    name: onDiskName,
    origin_name: displayName,
    path,
    size,
    ext: dottedExt,
    type: 'image',
    created_at: new Date(entry.createdAt).toISOString(),
    count: 1
  }
}
