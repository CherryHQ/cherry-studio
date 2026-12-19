import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'

import { AbsoluteFilePathSchema } from '@shared/types/file'

import { persistMineruZip } from '../mineruImages'
import { readMarkdownFromResponseZip } from '../resultPersistence'

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('readMarkdownFromResponseZip integration', () => {
  it('downloads a real response body, reads markdown from a real zip, and removes temporary files', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'file-processing-result-'))
    tempRoots.push(tempRoot)
    const tempDir = path.join(tempRoot, 'downloads')

    const zip = new JSZip()
    zip.file('bundle/output.md', Buffer.from('# real output'))
    zip.file('bundle/images/page-1.png', Buffer.from('png-bytes'))
    const zipBytes = await zip.generateAsync({ type: 'arraybuffer' })

    await expect(
      readMarkdownFromResponseZip({
        response: new Response(zipBytes),
        tempDir
      })
    ).resolves.toEqual(new Uint8Array(Buffer.from('# real output')))

    await expect(fs.readdir(tempDir)).resolves.toEqual([])
  })
})

describe('MinerU assets', () => {
  async function fixture() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mineru-images-'))
    tempRoots.push(root)
    const output = AbsoluteFilePathSchema.parse(path.join(root, 'a #1.md'))
    const assets = path.join(root, '.a #1.assets')
    const persist = async (zip: JSZip, enabled = true) => {
      const file = path.join(root, 'test.zip')
      await fs.writeFile(
        file,
        await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', platform: 'UNIX' })
      )
      return persistMineruZip(file, output, enabled)
    }
    return { root, output, assets, persist }
  }

  it('publishes hidden images beside an existing user assets folder', async () => {
    const { root, persist, output, assets } = await fixture()
    const userDir = path.join(root, 'a #1.assets')
    await fs.mkdir(userDir)
    await fs.writeFile(path.join(userDir, 'notes.md'), 'notes')
    await persist(new JSZip().file('full.md', '![](images/x.png)').file('images/x.png', 'image'))
    expect(await fs.readFile(output, 'utf8')).toBe('![](.a%20%231.assets/x.png)')
    expect(await fs.readFile(path.join(assets, 'x.png'), 'utf8')).toBe('image')
    expect(await fs.readFile(path.join(userDir, 'notes.md'), 'utf8')).toBe('notes')
  })

  it.each([
    '\uFEFF![figure](images/x.png)\nend',
    '![figure](images/x.png (Caption))',
    '![figure][id]\n\n[id]: images/x.png (Caption)'
  ])('preserves BOM and titles when rewriting %s', async (md) => {
    const { persist, output } = await fixture()
    await persist(new JSZip().file('full.md', md).file('images/x.png', 'image'))
    expect(await fs.readFile(output, 'utf8')).toBe(md.replace('images/', '.a%20%231.assets/'))
  })

  it('rewrites extracted images, preserving titles, code and unrelated destinations', async () => {
    const { persist, assets, output } = await fixture()
    const unchanged = [
      '![x](https://site/images/x.png)',
      '![](images/missing.jpg)',
      '`![](images/x.png)`',
      '~~~',
      '![](images/x.png)',
      '~~~'
    ]
    const md = [
      '![a](./images/x.png "title")',
      '![b](<images/a b.jpg>)',
      '![](images/a%20b.jpg)',
      '![ref][figure]',
      '[figure]: images/x.png',
      '<img src="images/x.png">',
      ...unchanged
    ].join('\n\n')
    await persist(
      new JSZip()
        .file('bundle/full.md', md)
        .file('bundle/images/x.png', 'x')
        .file('bundle/images/a b.jpg', 'y')
        .file('bundle/images/X.png', 'z')
        .file('bundle/images/.hidden.png', 'hidden')
        .file('bundle/images/link.png', 'x', { unixPermissions: 0o120777 })
        .file('bundle/images/a.html', 'html')
        .file('other/images/s.png', 'unrelated')
    )
    expect(await fs.readFile(output, 'utf8')).toBe(
      [
        '![a](.a%20%231.assets/x.png "title")',
        '![b](<.a%20%231.assets/a%20b.jpg>)',
        '![](.a%20%231.assets/a%20b.jpg)',
        '![ref][figure]',
        '[figure]: .a%20%231.assets/x.png',
        '<img src=".a%20%231.assets/x.png">',
        ...unchanged
      ].join('\n\n')
    )
    expect((await fs.readdir(assets)).filter((name) => !name.startsWith('.')).sort()).toEqual([
      '1-X.png',
      'a b.jpg',
      'x.png'
    ])
    expect(await fs.readFile(path.join(assets, '1-X.png'), 'utf8')).toBe('z')
  })

  it.each([true, false])(
    'preserves bytes and clears previous images when no images are retained (enabled=%s)',
    async (enabled) => {
      const { persist, assets, output } = await fixture()
      await persist(new JSZip().file('out.md', 'old').file('images/x.jpg', 'x'))
      const md = Buffer.from('\ufeff![](images/x.jpg)\r\n')
      const zip = new JSZip().file('out.md', md)
      if (!enabled) zip.file('images/x.jpg', 'x')
      await persist(zip, enabled)
      expect(await fs.readFile(output)).toEqual(md)
      await expect(fs.stat(assets)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  )

  it.each(['traversal', 'count', 'size'])('rejects %s without publishing partial results', async (kind) => {
    const { root, persist } = await fixture()
    const zip = new JSZip().file('out.md', 'ok').file('images/x.png', 'x')
    if (kind === 'traversal') zip.file('images/../escape.jpg', 'unsafe')
    if (kind === 'count') for (let i = 0; i < 500; i++) zip.file('images/' + i + '.jpg', 'x')
    if (kind === 'size') zip.file('images/huge.png', Buffer.alloc(20 * 1024 * 1024 + 1))
    await expect(persist(zip)).rejects.toThrow(/Malicious entry|Too many|limit/i)
    expect(await fs.readdir(root)).toEqual(['test.zip'])
  })

  it('refuses to overwrite an unrelated sibling directory', async () => {
    const { persist, assets } = await fixture()
    await fs.mkdir(assets)
    await fs.writeFile(path.join(assets, 'user.txt'), 'keep')
    await expect(persist(new JSZip().file('out.md', 'file').file('images/x.png', 'x'))).rejects.toThrow()
    expect(await fs.readFile(path.join(assets, 'user.txt'), 'utf8')).toBe('keep')
  })

  it('restores the previous assets when the Markdown commit fails', async () => {
    const { root, persist, assets, output } = await fixture()
    const zip = new JSZip().file('out.md', 'file').file('images/x.png', 'original')
    await persist(zip)
    await fs.unlink(output)
    await fs.mkdir(output)
    await expect(persist(zip.file('images/x.png', 'replacement'))).rejects.toThrow()
    expect(await fs.readFile(path.join(assets, 'x.png'), 'utf8')).toBe('original')
    expect((await fs.readdir(root)).filter((name) => name.startsWith('.mineru'))).toEqual([])
  })
})
