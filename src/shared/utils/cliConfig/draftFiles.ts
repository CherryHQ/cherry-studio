import { parseDotenv } from './dotenv'
import {
  type CliConfigFileReader,
  type CliConfigReadFiles,
  type CliConfigReadFile,
  parseJsonOrThrow,
  parseTomlOrThrow,
  parseYamlOrThrow,
  requireReadFile
} from './file'
import { CLI_CONFIG_FILE_SPECS } from './targets'
import type { CliConfigFileDraft, CliConfigTarget } from './types'

export function getDraftFile(
  files: CliConfigFileDraft[] | undefined,
  target: CliConfigTarget
): CliConfigFileDraft | undefined {
  return files?.find((file) => file.target === target)
}

/**
 * Read view for a draft rebuild: targets covered by an in-progress draft are served
 * from it (no disk IO — a failing read must not block a rebuild the draft already
 * has everything for); only uncovered targets cross to `code_cli.read_config`.
 */
export async function readConfigFilesForDraft(
  reader: CliConfigFileReader,
  targets: readonly CliConfigTarget[],
  files: CliConfigFileDraft[] | undefined
): Promise<CliConfigReadFiles> {
  const uncovered = targets.filter((target) => !getDraftFile(files, target))
  const read = uncovered.length ? await reader(uncovered) : new Map<CliConfigTarget, CliConfigReadFile>()
  for (const target of targets) {
    const draft = getDraftFile(files, target)

    if (draft && !read.has(target)) read.set(target, { path: draft.path, content: draft.content })
  }

  return read
}

/** Draft entry for freshly-rendered content; the path is the main-resolved one from the batch read. */
export function makeDraftFile(target: CliConfigTarget, content: string, read: CliConfigReadFiles): CliConfigFileDraft {
  const spec = CLI_CONFIG_FILE_SPECS[target]

  return { target, label: spec.label, path: requireReadFile(target, read).path, language: spec.language, content }
}

export function createCliConfigDraftFiles(
  files: Array<CliConfigReadFile & { target: CliConfigTarget }>
): CliConfigFileDraft[] {
  const read = new Map(files.map((file) => [file.target, file]))
  return files.map((file) => makeDraftFile(file.target, file.content ?? '', read))
}

/** Current text of `target`: an in-progress draft overrides the on-disk file ('' when missing on disk). */
export function readDraftFileText(
  target: CliConfigTarget,
  files: CliConfigFileDraft[] | undefined,
  read: CliConfigReadFiles
): string {
  const draft = getDraftFile(files, target)

  if (draft) return draft.content

  return requireReadFile(target, read).content ?? ''
}

/** Parse a draft/on-disk config file, wrapping a parse failure with the file's label and path. */
export function readAndParseDraftFile<T>(
  target: CliConfigTarget,
  parseFn: (content: string) => T,
  files: CliConfigFileDraft[] | undefined,
  read: CliConfigReadFiles
): T {
  const content = readDraftFileText(target, files, read)

  try {
    return parseFn(content)
  } catch (err) {
    // parseFn (parseJsonOrThrow/parseTomlOrThrow) already redacts its own message at the source.
    const spec = CLI_CONFIG_FILE_SPECS[target]
    const path = getDraftFile(files, target)?.path ?? requireReadFile(target, read).path
    const rawMessage = err instanceof Error ? err.message : String(err)
    throw new Error(`Failed to parse ${spec.label} at ${path}: ${rawMessage}`)
  }
}

/** Parse a draft file already in hand, wrapping a parse failure with the file's label and path. */
export function parseDraftFileOrThrow<T>(
  target: CliConfigTarget,
  files: CliConfigFileDraft[] | undefined,
  parseFn: (content: string) => T
): T {
  const draft = getDraftFile(files, target)
  const spec = CLI_CONFIG_FILE_SPECS[target]

  try {
    return parseFn(draft?.content ?? '')
  } catch (err) {
    // parseFn already redacts its own message at the source, as in readAndParseDraftFile.
    const rawMessage = err instanceof Error ? err.message : String(err)
    throw new Error(`Failed to parse ${spec.label} at ${draft?.path ?? spec.path}: ${rawMessage}`)
  }
}

export function validateCliConfigDraftForWrite(files: CliConfigFileDraft[]): void {
  for (const file of files) {
    switch (file.language) {
      case 'json':
        parseJsonOrThrow(file.content)
        break
      case 'toml':
        parseTomlOrThrow(file.content)
        break
      case 'dotenv':
        parseDotenv(file.content)
        break
      case 'yaml':
        if (CLI_CONFIG_FILE_SPECS[file.target].yamlRoot === 'sequence') {
          parseYamlOrThrow(file.content, 'sequence')
        } else {
          parseYamlOrThrow(file.content)
        }
        break
    }
  }
}
