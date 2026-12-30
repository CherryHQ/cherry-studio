/**
 * File module — public surface.
 *
 * The file module uses a **facade + private internals** pattern. This barrel is
 * the module's single public door: FileManager consumers and File IPC adapters
 * import from here. Nothing outside the module imports implementation files
 * under `./internal/*` or `./utils/*` directly.
 *
 * - `FileManager` and `DirectoryTreeManager` are lifecycle services
 *   (`@Injectable`, `@ServicePhase(Phase.WhenReady)`). Their **classes** are
 *   exported here for the composition root (`serviceRegistry`) to register —
 *   exactly like the feature barrels (`@main/features/knowledge` →
 *   `KnowledgeService`). Runtime code resolves the singletons via
 *   `application.get('FileManager')` / `application.get('DirectoryTreeManager')`;
 *   do not `new` them or call methods off these exports directly.
 * - Implementation lives under `./internal/*` (entry / content / system ops),
 *   `./tree/*`, `./utils/*`, and `./watcher.ts` as private modules. Narrow
 *   documented helpers are re-exported below for legitimate outside callers.
 * - Pure FS / path / metadata primitives live under `@main/utils/file` (open
 *   to the entire Main process). Modules that need raw
 *   `atomicWriteFile` / `stat` etc. import that barrel directly.
 * - `FileObservationService` owns watcher resources shared by tree and file consumers.
 * - `./danglingCache.ts` is a file-module singleton; renderer reads route
 *   through File IpcApi, while FileManager and watcher operations update it.
 *
 * If you find yourself reaching into an internal path, the answer is almost
 * certainly "add a FileManager method or expose a narrow helper here" instead.
 */

// Service classes — exported for the composition root (serviceRegistry) to
// register. Runtime code uses `application.get(...)`, not these exports.
export type {
  AtomicWriteStream,
  CreateInternalEntryParams,
  EnsureExternalEntryParams,
  FileVersion,
  IFileManager,
  ReadResult
} from './FileManager'
export { FileManager } from './FileManager'
export { classifyFileFailure } from './failureFacts'
export { FileEditService } from './FileEditService'
export { FileSaveStreamService } from './FileSaveStreamService'
export { ContentCommittedMetadataPendingError, StaleVersionError } from './FileManager'
export { DirectoryTreeManager, DirectoryTreeStoppedError, type TreeOwner } from './tree/DirectoryTreeManager'

// DanglingCache: interface and singleton are both exported for in-process
// callers (orphanSweep, business services querying live state). External
// imports of the singleton should stay narrow — treat the barrel-exported
// value as read-only from outside the file module.
export type {
  DanglingCache,
  DanglingCacheOptions,
  DanglingListener,
  DanglingStateChangedEvent,
  ObservedPresence
} from './danglingCache'
export { createDanglingCacheImpl, danglingCache } from './danglingCache'

// VersionCache: interface only. The runtime instance is a private class
// field on each `FileManager` (not a module singleton) and is not exposed
// via the barrel — see file-manager-architecture.md §1.6.1 / §12.
export type { VersionCache } from './versionCache'

// Projection helper: managed FileEntry → live on-disk FileInfo descriptor.
export { toFileInfo } from './toFileInfo'

// Path-level system helpers. `safeOpen` is the public default-open primitive and
// `openRequestPath` is the only sanctioned door for renderer-supplied path text;
// raw Electron shell access remains internal to the file module.
export { copyFileToClipboard, getClipboardCopyStatus, safeOpen, showInFolder } from './system'

// Handle dispatch — resolves a `FileHandle` to its operation. The public
// entry point for the File IPC handlers (kept out of `internal/` deep imports).
export { dispatchHandle } from './internal/dispatch'

// Path-level content helpers for FileHandle routes and the path-only conditional write.
export { runPathMutationExclusive } from './pathMutationLock'
export { readByPath, readChunkByPath, writeIfUnchangedByPath } from './utils/content'

// Live on-disk metadata by path (`fs.stat` projection). Consumed by the File
// IPC batch-metadata handler.
export { assertOutsideManagedStorageMutation, isInsideManagedStorage } from './utils/managedStorageGuard'
export { getMetadataByPath } from './utils/metadata'
export { openRequestPath, resolveRequestedPath } from './utils/requestedPath'

// Directory listing primitives. Consumed by legacy IPC directory routes
// (pending IpcApi migration).
export { listDirectory, listDirectoryEntries } from './tree/search'

export {
  assertPersonalAssistantChannelUploadTx,
  assertPersonalAssistantUploadTx,
  consumePersonalAssistantChannelUploads,
  consumePersonalAssistantUploads,
  createPersonalAssistantChannelUpload,
  createPersonalAssistantUpload,
  requirePersonalAssistantSender
} from './personalAssistantUploads'

export {
  assertClaimedWorkspaceFilesTx,
  claimPersonalAssistantWorkspaceFiles,
  openPersonalAssistantWorkspaceFile,
  type PendingWorkspaceFile,
  personalAssistantWorkspaceFilePath,
  resolveWorkspaceFileProjectTx,
  selectPersonalAssistantWorkspaceFile,
  workspaceFilePart
} from './personalAssistantWorkspaceFiles'

export { FileIntakeService, FileIntakeError, type FileIntakeOwner } from './FileIntakeService'

export { FileObservationService } from './observation/FileObservationService'
