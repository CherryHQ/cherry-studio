import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'

import { expect, it } from 'vitest'

import { openDeepseekArchive } from '../deepseekArchive'
import { archiveFixture, conversation } from './fixtures'

it('reads the source tree from the original ZIP without flattening it', async () => {
  const archive = await openDeepseekArchive(await archiveFixture())
  try {
    expect(await archive.load('sample')).toEqual(conversation())
  } finally {
    await archive.close()
  }
})
it('keeps the digest and parsed contents on the opened ZIP when its path is replaced', async () => {
  const file = await archiveFixture()
  const digest = createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
  const archive = await openDeepseekArchive(file)
  try {
    await rename(file, `${file}.original`)
    const replacement = conversation()
    replacement.title = 'Replacement contents'
    await writeFile(file, await readFile(await archiveFixture([], 3, replacement)))
    expect(archive.digest).toBe(digest)
    expect((await archive.load('sample')).title).toBe(conversation().title)
  } finally {
    await archive.close()
  }
})

it('rejects in-place changes to the opened ZIP before reading a conversation', async () => {
  const file = await archiveFixture()
  const archive = await openDeepseekArchive(file)
  try {
    await writeFile(file, 'replaced in place')
    await expect(archive.load('sample')).rejects.toThrow('Import file changed')
  } finally {
    await archive.close()
  }
})
it.each([
  ['manifest.json', '{}'],
  ['Manifest.json', '{}']
])('rejects duplicate and folded archive paths (%s)', async (name, value) => {
  await expect(openDeepseekArchive(await archiveFixture([[name, value]]))).rejects.toThrow()
})
it('rejects unsupported versions before creating data', async () => {
  await expect(openDeepseekArchive(await archiveFixture([], 2))).rejects.toThrow('Unsupported DeepSeek export version')
  for (const version of [3, 4, '3']) {
    const archive = await openDeepseekArchive(await archiveFixture([], version as number))
    try {
      expect((await archive.load('sample')).id).toBe('sample')
    } finally {
      await archive.close()
    }
  }
})

it('rejects link entries before reading any conversation', async () => {
  const file = await archiveFixture()
  const zip = await readFile(file)
  const header = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  zip.writeUInt32LE(0xa1ff0000, header + 38)
  await writeFile(file, zip)
  await expect(openDeepseekArchive(file)).rejects.toThrow('Unsupported ZIP entry')
})
it('rejects oversized declared entries before inflating their payloads', async () => {
  const file = await archiveFixture([['large.txt', 'x'.repeat(33 * 1024 * 1024)]])
  await expect(openDeepseekArchive(file)).rejects.toThrow('extraction limits')
})

it.each([false, true])('validates repeated attachment IDs across messages (conflict: %s)', async (conflict) => {
  const source = conversation()
  const attachment = {
    id: 'shared',
    file_name: 'image.png',
    file_size: 1,
    export_path: 'files/one.png',
    is_image: true
  }
  source.messages[0].fragments.push({ type: 'FILE', files: [attachment] })
  source.messages[1].fragments.push({
    type: 'FILE',
    files: [{ ...attachment, export_path: conflict ? 'files/two.png' : attachment.export_path }]
  })
  const archive = await openDeepseekArchive(
    await archiveFixture(
      [
        ['files/one.png', 'a'],
        ['files/two.png', 'b']
      ],
      3,
      source
    )
  )
  try {
    if (conflict) await expect(archive.load('sample')).rejects.toThrow('Conflicting DeepSeek attachment ID')
    else expect(await archive.load('sample')).toEqual(source)
  } finally {
    await archive.close()
  }
})

it.each([['files/image.png'], ['files/directory/'], ['../image.png']])(
  'downgrades an invalid attachment reference to missing instead of aborting (%s)',
  async (exportPath) => {
    const source = conversation()
    source.messages[0].fragments.push({
      type: 'FILE',
      files: [{ id: 'image', file_name: 'image.png', file_size: 2, export_path: exportPath, is_image: true }]
    })
    const archive = await openDeepseekArchive(
      await archiveFixture(
        [
          ['files/image.png', 'x'],
          ['files/directory/', '']
        ],
        3,
        source
      )
    )
    try {
      const result = await archive.load('sample')
      const files = result.messages[0].fragments.flatMap((part) =>
        part.type === 'FILE' && 'files' in part ? (part as { files: Array<{ export_path: string | null }> }).files : []
      )
      expect(files[0].export_path).toBeNull()
    } finally {
      await archive.close()
    }
  }
)

it.each([
  ['files/missing.png', true],
  ['files/another.png', false],
  [null, false]
])('compares original descriptors for repeated unavailable attachments (%s)', async (path, sameAttachment) => {
  const source = conversation()
  const attachment = {
    id: 'shared',
    file_name: 'image.png',
    file_size: 65 * 1024 * 1024,
    export_path: 'files/missing.png',
    is_image: true
  }
  source.messages[0].fragments.push({ type: 'FILE', files: [attachment] })
  source.messages[1].fragments.push({ type: 'FILE', files: [{ ...attachment, export_path: path }] })
  const archive = await openDeepseekArchive(await archiveFixture([], 3, source))
  try {
    if (sameAttachment) {
      const result = await archive.load('sample')
      for (const message of result.messages.slice(0, 2)) {
        expect(message.fragments).toContainEqual({ type: 'FILE', files: [{ ...attachment, export_path: null }] })
      }
    } else {
      await expect(archive.load('sample')).rejects.toThrow('Conflicting DeepSeek attachment ID')
    }
  } finally {
    await archive.close()
  }
})

it('tolerates stale message counts and extra session files', async () => {
  const { archiveFixtureMulti, conversation } = await import('./fixtures')
  const first = conversation()
  first.id = 'first'
  const second = conversation()
  second.id = 'second'
  second.title = 'Second'
  // Both sessions really have 3 messages; the index claims 999 and 0.
  const file = await archiveFixtureMulti(
    [first, second],
    [['chat_sessions/extra.json', JSON.stringify(first)]],
    3,
    [999, 0]
  )
  const archive = await openDeepseekArchive(file)
  try {
    // Index IDs are the source of truth; extra files are ignored and stale counts do not abort or truncate.
    expect(archive.index.map((item) => item.id)).toEqual(['first', 'second'])
    expect((await archive.load('first')).messages).toHaveLength(3)
    expect((await archive.load('first')).id).toBe('first')
    expect((await archive.load('second')).title).toBe('Second')
    expect((await archive.load('second')).messages).toHaveLength(3)
  } finally {
    await archive.close()
  }

  // Wrongly-typed counts are ignored too, not trusted or fatal.
  const corruptFile = await archiveFixtureMulti([first, second], [], 3, ['corrupt', { count: 3 }])
  const corruptArchive = await openDeepseekArchive(corruptFile)
  try {
    expect(corruptArchive.index.map((item) => item.id)).toEqual(['first', 'second'])
    expect((await corruptArchive.load('first')).messages).toHaveLength(3)
  } finally {
    await corruptArchive.close()
  }
})

it('preserves unknown fragments through ZIP loading for inert provenance', async () => {
  const source = conversation()
  source.messages[0].fragments.push({ type: 'PATTERN', stage: 'agent-run' })
  const archive = await openDeepseekArchive(await archiveFixture([], 3, source))
  try {
    const loaded = await archive.load('sample')
    expect(loaded.messages[0].fragments).toContainEqual({ type: 'PATTERN', stage: 'agent-run' })
  } finally {
    await archive.close()
  }
})

it('accepts conversations whose attachments exceed 64 MiB and streams entries in chunks', async () => {
  const source = conversation()
  const entrySize = 22 * 1024 * 1024
  const payload = 'a'.repeat(entrySize)
  const files = ['one', 'two', 'three'].map((name) => ({
    id: `att-${name}`,
    file_name: `${name}.bin`,
    file_size: entrySize,
    export_path: `files/${name}.bin`,
    is_image: false
  }))
  source.messages[0].fragments.push({ type: 'FILE', files })
  const archive = await openDeepseekArchive(
    await archiveFixture(
      files.map((item) => [item.export_path, payload]),
      3,
      source
    )
  )
  try {
    const loaded = await archive.load('sample')
    expect(loaded.messages[0].fragments).toContainEqual({ type: 'FILE', files })
    let chunks = 0
    let streamedBytes = 0
    for await (const chunk of archive.openStream('files/one.bin')) {
      chunks++
      streamedBytes += chunk.length
    }
    expect(chunks).toBeGreaterThan(1)
    expect(streamedBytes).toBe(entrySize)
  } finally {
    await archive.close()
  }
})

it('rejects object-valued ids at the archive boundary before publication', async () => {
  const source = conversation() as unknown as Record<string, unknown>
  source['messages'] = [
    { id: { value: 1 }, parent_id: null, role: 'USER', inserted_at: '2026-01-01T00:00:00Z', fragments: [] },
    { id: { value: 2 }, parent_id: { value: 1 }, role: 'ASSISTANT', inserted_at: '2026-01-01T00:00:01Z', fragments: [] }
  ]
  const archive = await openDeepseekArchive(await archiveFixture([], 3, source as never))
  try {
    await expect(archive.load('sample')).rejects.toThrow()
  } finally {
    await archive.close()
  }
})

it('rejects in-place ZIP changes detected after opening a streamed entry', async () => {
  const source = conversation()
  const payload = 'b'.repeat(256 * 1024)
  source.messages[0].fragments.push({
    type: 'FILE',
    files: [
      { id: 'doc', file_name: 'doc.txt', file_size: payload.length, export_path: 'files/doc.txt', is_image: false }
    ]
  })
  const file = await archiveFixture([['files/doc.txt', payload]], 3, source)
  const archive = await openDeepseekArchive(file)
  try {
    const iterator = archive.openStream('files/doc.txt')[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.done).toBe(false)
    await writeFile(file, 'mutated in place')
    await expect(
      (async () => {
        while (!(await iterator.next()).done) {
          // drain remaining chunks until EOF check runs
        }
      })()
    ).rejects.toThrow('Import file changed')
  } finally {
    await archive.close()
  }
})
