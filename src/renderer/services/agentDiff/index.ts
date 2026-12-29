export { getCanonicalDiffBlocks, projectFileEdits, loadRecordedEdits, loadDeferredCanonicalEdits } from './fileEdits'
export { DiffLane, heavyEdits } from './jobs'
export { DiffFileCache } from './fileCache'
export {
  type CachedDiffSessionSnapshot,
  clearCachedSession,
  estimateScopeFilesBytes,
  getCachedSessionFiles,
  getRegistryDiffCache,
  MAX_CACHED_FILES_PER_SCOPE,
  saveCachedSessionFiles,
  SCOPE_FILES_CACHE_BYTES
} from './diffPanelSessionCache'
