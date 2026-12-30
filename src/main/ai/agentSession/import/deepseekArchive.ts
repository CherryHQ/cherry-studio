import { createHash } from 'node:crypto'
import { close, createReadStream, fstat, open } from 'node:fs'
import { promisify } from 'node:util'

import StreamZip from 'node-stream-zip'
import * as z from 'zod'

import { assertNoFoldedPathCollisions } from '@main/utils/zipSafety'

import { deepseekFiles, deepseekIndexSchema, parseDeepseekConversation } from './deepseek'

const MAX_ENTRY_BYTES = 32 * 1024 * 1024
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024

function assertSafeZipPath(name: string) {
  if (
    !name ||
    name.includes('\\') ||
    name.startsWith('/') ||
    /^[A-Za-z]:/.test(name) ||
    name.split('/').some((part) => part === '..' || part === '.')
  )
    throw new Error('Unsafe ZIP path')
}

export async function openDeepseekArchive(file: string) {
  const fd = await promisify(open)(file, 'r')
  let release = () => promisify(close)(fd)
  try {
    const source = await promisify(fstat)(fd)
    if (source.size > MAX_ARCHIVE_BYTES) throw new Error('DeepSeek archive is too large')
    const assertUnchanged = async () => {
      const current = await promisify(fstat)(fd)
      if (current.size !== source.size || current.mtimeMs !== source.mtimeMs) throw new Error('Import file changed')
    }
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file, { fd, autoClose: false, start: 0 })) hash.update(chunk)
    await assertUnchanged()
    const digest = hash.digest('hex')
    const zip = new StreamZip.async({ fd })
    release = () => zip.close()
    const entries = await zip.entries()
    const names = Object.keys(entries)
    if (names.length !== (await zip.entriesCount) || names.length > 20_000)
      throw new Error('Duplicate or excessive ZIP entries')
    assertNoFoldedPathCollisions(names)
    let total = 0
    for (const entry of Object.values(entries)) {
      const mode = (entry.attr >>> 16) & 0xf000
      if ((mode !== 0 && mode !== 0x8000 && mode !== 0x4000) || entry.encrypted)
        throw new Error('Unsupported ZIP entry')
      assertSafeZipPath(entry.name)
      total += entry.size
      if (entry.size > MAX_ENTRY_BYTES || total > MAX_TOTAL_BYTES)
        throw new Error('DeepSeek archive exceeds extraction limits')
    }
    const openStream = async function* (name: string): AsyncGenerator<Buffer, void, void> {
      await assertUnchanged()
      const entry = entries[name]
      if (!entry?.isFile) throw new Error(`Missing DeepSeek archive entry: ${name}`)
      const source = await zip.stream(name)
      let size = 0
      let completed = false
      try {
        for await (const chunk of source) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          size += bytes.length
          if (size > MAX_ENTRY_BYTES || size > entry.size) throw new Error('DeepSeek entry exceeds declared size')
          yield bytes
        }
        completed = true
      } finally {
        if (!completed && 'destroy' in source && typeof source.destroy === 'function') {
          source.destroy()
        }
      }
      if (size !== entry.size) throw new Error('Incomplete DeepSeek archive entry')
      await assertUnchanged()
    }
    const read = async (name: string): Promise<Buffer> => {
      const chunks: Buffer[] = []
      for await (const chunk of openStream(name)) chunks.push(chunk)
      return Buffer.concat(chunks)
    }
    const json = async (name: string): Promise<unknown> => JSON.parse((await read(name)).toString('utf8'))
    z.object({ export_format_version: z.literal(3) }).parse(await json('manifest.json'))
    const index = deepseekIndexSchema.parse(await json('chat_session_index.json'))
    if (new Set(index.map((item) => item.id)).size !== index.length)
      throw new Error('Duplicate DeepSeek conversation ID')
    const sessionNames = new Set(names.filter((name) => /^chat_sessions\/[^/]+\.json$/.test(name)))
    if (sessionNames.size !== index.length) throw new Error('DeepSeek index does not match sessions')
    const load = async (id: string) => {
      const name = `chat_sessions/${id}.json`
      if (!sessionNames.has(name)) throw new Error('Missing DeepSeek conversation')
      const raw = await json(name)
      // Fragments this build doesn't model yet (e.g. agent-run stage records
      // like PATTERN/RATIO/RESULTS) are dropped before validation, so a single
      // bad fragment cannot abort the whole import.
      const KNOWN_FRAGMENT_TYPES = new Set([
        'REQUEST',
        'RESPONSE',
        'TEMPLATE_RESPONSE',
        'CONTENT_RISK',
        'THINK',
        'FILE',
        'TOOL_OPEN',
        'TOOL_SEARCH',
        'TOOL_IMAGE_SEARCH'
      ])
      const conversation = raw as { messages?: Array<{ fragments?: unknown[] }> } | null | undefined
      if (Array.isArray(conversation?.messages)) {
        for (const message of conversation.messages) {
          if (!Array.isArray(message.fragments)) continue
          message.fragments = message.fragments.filter((fragment) => {
            const f = fragment as { type?: string } | null
            return f != null && KNOWN_FRAGMENT_TYPES.has(f.type ?? '')
          })
        }
      }
      let value: ReturnType<typeof parseDeepseekConversation>
      try {
        value = parseDeepseekConversation(raw)
      } catch (error) {
        throw new Error(`Invalid DeepSeek conversation ${id}`, { cause: error })
      }
      if (value.id !== id || value.messages.length !== index.find((item) => item.id === id)?.message_count)
        throw new Error('DeepSeek index does not match conversation')
      const attachments = deepseekFiles(value)
      const filesById = new Map<string, (typeof attachments)[number]>()
      for (const attachment of attachments) {
        const previous = filesById.get(attachment.id)
        if (
          previous &&
          (previous.export_path !== attachment.export_path ||
            previous.file_name !== attachment.file_name ||
            previous.file_size !== attachment.file_size ||
            previous.is_image !== attachment.is_image)
        )
          throw new Error('Conflicting DeepSeek attachment ID')
        filesById.set(attachment.id, attachment)
      }

      for (const attachment of attachments) {
        const path = attachment.export_path
        if (path === null) continue
        assertSafeZipPath(path)
        if (!Object.hasOwn(entries, path)) {
          attachment.export_path = null
          continue
        }
        const entry = entries[path]
        if (!entry.isFile || entry.size !== attachment.file_size)
          throw new Error('Missing or invalid DeepSeek attachment')
      }
      return value
    }
    return { digest, index, load, read, openStream, close: release }
  } catch (error) {
    await release()
    throw error
  }
}
