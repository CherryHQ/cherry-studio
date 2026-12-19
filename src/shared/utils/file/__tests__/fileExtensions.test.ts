import mime from 'mime'
import { describe, expect, it } from 'vitest'

import {
  archiveExts,
  audioExts,
  browserImageExts,
  documentExts,
  imageExts,
  isBrowserImageExt,
  knowledgeFileProcessingExts,
  knowledgeSupportedFileExts,
  textExts,
  videoExts
} from '../fileExtensions'

// These three lists are easy to let drift apart (the original bug: artifact reservation keyed
// off a different list than routing did, so `.xls`'s processed `.md` artifact was never
// reserved). Pin the intended relationships so a future edit to one list can't silently
// reintroduce that class of inconsistency, and pin the deliberate PDF-only narrowing of
// the processing list so it can't be silently widened back.
describe('knowledge file-extension source-of-truth invariants', () => {
  const supported = new Set<string>(knowledgeSupportedFileExts)
  const processing = new Set<string>(knowledgeFileProcessingExts)

  it('only processes files the knowledge base also accepts (processing ⊆ supported)', () => {
    const orphanProcessing = knowledgeFileProcessingExts.filter((ext) => !supported.has(ext))
    expect(orphanProcessing).toEqual([])
  })

  it('accepts OpenDocument and RTF formats through AnydocReader, not a processor', () => {
    for (const ext of ['.odt', '.odp', '.ods', '.rtf']) {
      expect(supported.has(ext)).toBe(true)
      expect(processing.has(ext)).toBe(false)
    }
  })
})

describe('media file-extension catalog invariants', () => {
  it('resolves every media extension under its matching MIME type via mime', () => {
    const mismatches: string[] = []
    for (const [name, prefix, exts] of [
      ['imageExts', 'image/', imageExts],
      ['videoExts', 'video/', videoExts],
      ['audioExts', 'audio/', audioExts]
    ] as const) {
      for (const ext of exts) {
        const resolved = mime.getType(ext)
        if (!resolved?.startsWith(prefix)) mismatches.push(`${name}: ${ext} -> ${String(resolved)}`)
      }
    }
    expect(mismatches).toEqual([])
  })

  it('keeps media catalogs disjoint from each other and from text/document/archive catalogs', () => {
    const seen = new Map<string, string>()
    const collisions: string[] = []
    for (const [name, exts] of [
      ['imageExts', imageExts],
      ['videoExts', videoExts],
      ['audioExts', audioExts]
    ] as const) {
      for (const ext of exts) {
        if (seen.has(ext)) collisions.push(`${ext}: ${seen.get(ext)} + ${name}`)
        else seen.set(ext, name)
      }
    }
    const nonMedia = new Set<string>([...textExts, ...documentExts, ...archiveExts].map((e) => e.toLowerCase()))
    for (const [ext, catalog] of seen) {
      if (nonMedia.has(ext)) collisions.push(`${ext}: ${catalog} + non-media`)
    }
    expect(collisions).toEqual([])
  })

  it('covers common consumer formats while excluding ambiguous text-colliding extensions', () => {
    expect(audioExts).toEqual(expect.arrayContaining(['.m4a', '.opus', '.wma', '.aiff', '.midi']))
    expect(imageExts).toEqual(expect.arrayContaining(['.heic', '.heif', '.avif', '.ico', '.tiff', '.apng']))
    expect(videoExts).toEqual(expect.arrayContaining(['.webm', '.m4v', '.mov', '.3gp', '.mpeg']))

    const allMedia = new Set([...imageExts, ...videoExts, ...audioExts])
    for (const excluded of [
      '.svg',
      '.svgz',
      '.ts',
      '.mts',
      '.dts',
      '.mid',
      '.asf',
      '.caf',
      '.amr',
      '.jxl',
      '.ra',
      '.aif',
      '.au'
    ]) {
      expect(allMedia.has(excluded)).toBe(false)
    }
  })

  it('keeps browser-decodable image previews separate from HEIC/HEIF/TIFF', () => {
    const allImages = new Set(imageExts)
    for (const ext of browserImageExts) {
      expect(allImages.has(ext)).toBe(true)
      expect(isBrowserImageExt(ext)).toBe(true)
      expect(isBrowserImageExt(ext.slice(1).toUpperCase())).toBe(true)
    }
    for (const nonBrowser of ['.heic', '.heif', '.tif', '.tiff']) {
      expect(isBrowserImageExt(nonBrowser)).toBe(false)
      expect(isBrowserImageExt(nonBrowser.slice(1))).toBe(false)
    }
  })
})
