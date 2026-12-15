import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import JSZip from 'jszip'
import * as tar from 'tar'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

import { installBinaryAgent } from '../installBinary'

const exec = promisify(execFile)

describe('system binary installation', () => {
  let root: string
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "ACP 'system "))
    vi.mocked(application.getPath).mockImplementation((key, file) => {
      const directory = path.join(root, key === 'external.acp.bin' ? 'bin' : 'agents')
      return file ? path.join(directory, file) : directory
    })
  })
  afterEach(async () => {
    vi.unstubAllGlobals()
    await fs.rm(root, { recursive: true, force: true })
  })
  const serve = (body: Buffer) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(body)))
    )

  it('extracts a zip, verifies its digest and publishes a command without breaking sibling resources', async () => {
    const zip = new JSZip()
    zip.file('bundle/agent', Buffer.from('#!/bin/sh\ncat "$(dirname "$0")/resource"\n'))
    zip.file('bundle/resource', Buffer.from('installed agent'))
    const body = await zip.generateAsync({ type: 'nodebuffer' })
    serve(body)
    const command = await installBinaryAgent(
      'example-agent',
      {
        manager: 'binary',
        version: '1.0.0',
        archive: 'https://example.com/agent.zip',
        cmd: './bundle/agent',
        sha256: createHash('sha256').update(body).digest('hex')
      },
      new AbortController().signal
    )
    expect(command).toBe(path.join(root, 'bin', process.platform === 'win32' ? 'example-agent.cmd' : 'example-agent'))
    if (process.platform !== 'win32') expect((await exec(command)).stdout).toBe('installed agent')
  })

  it('keeps the old binary usable when upgrade fails, then atomically replaces its launcher', async () => {
    const recipe = {
      manager: 'binary' as const,
      version: '1.0.0',
      archive: 'https://example.com/agent',
      cmd: './agent'
    }
    const signal = new AbortController().signal
    serve(Buffer.from('#!/bin/sh\necho old\n'))
    const entry = await installBinaryAgent('example-agent', recipe, signal)
    const original = await fs.readFile(entry, 'utf8')
    serve(Buffer.from('#!/bin/sh\necho new\n'))
    await expect(
      installBinaryAgent('example-agent', { ...recipe, version: '2.0.0', sha256: '0'.repeat(64) }, signal, entry)
    ).rejects.toThrow('SHA-256')
    expect(await fs.readFile(entry, 'utf8')).toBe(original)
    await installBinaryAgent('example-agent', { ...recipe, version: '2.0.0' }, signal, entry)
    if (process.platform !== 'win32') expect((await exec(entry)).stdout).toBe('new\n')
    expect(await fs.readdir(path.dirname(entry))).toEqual([path.basename(entry)])
  })

  it('preserves the existing launcher when staged verification fails and allows subsequent repair', async () => {
    const recipe = {
      manager: 'binary' as const,
      version: '1.0.0',
      archive: 'https://example.com/agent',
      cmd: './agent'
    }
    const signal = new AbortController().signal
    serve(Buffer.from('#!/bin/sh\necho v1\n'))
    const entry = await installBinaryAgent('example-agent', recipe, signal)
    const original = await fs.readFile(entry, 'utf8')

    serve(Buffer.from('#!/bin/sh\nexit 1\n'))
    await expect(
      installBinaryAgent('example-agent', { ...recipe, version: '2.0.0' }, signal, entry, async () => {
        throw new Error('Installed executable failed verification (--version)')
      })
    ).rejects.toThrow('--version')
    expect(await fs.readFile(entry, 'utf8')).toBe(original)
    if (process.platform !== 'win32') expect((await exec(entry)).stdout).toBe('v1\n')
    expect(await fs.readdir(path.join(root, 'agents'))).toHaveLength(1)

    serve(Buffer.from('#!/bin/sh\necho v2\n'))
    await installBinaryAgent('example-agent', { ...recipe, version: '2.0.0' }, signal, entry, async (staged) => {
      if (process.platform !== 'win32') await exec(staged)
    })
    if (process.platform !== 'win32') expect((await exec(entry)).stdout).toBe('v2\n')
  })

  it('cleans up staging without publishing entry when fresh install verification fails, allowing retry', async () => {
    const recipe = {
      manager: 'binary' as const,
      version: '1.0.0',
      archive: 'https://example.com/agent',
      cmd: './agent'
    }
    const signal = new AbortController().signal
    serve(Buffer.from('#!/bin/sh\nexit 1\n'))
    await expect(
      installBinaryAgent('example-agent', recipe, signal, undefined, async () => {
        throw new Error('Installed executable failed verification (--version)')
      })
    ).rejects.toThrow('--version')
    expect(await fs.readdir(path.join(root, 'agents'))).toEqual([])
    await expect(fs.stat(path.join(root, 'bin'))).rejects.toMatchObject({ code: 'ENOENT' })

    serve(Buffer.from('#!/bin/sh\necho ok\n'))
    const entry = await installBinaryAgent('example-agent', recipe, signal, undefined, async (staged) => {
      if (process.platform !== 'win32') await exec(staged)
    })
    if (process.platform !== 'win32') expect((await exec(entry)).stdout).toBe('ok\n')
  })

  it('discards the staged binary if installation is cancelled during successful verification', async () => {
    const recipe = {
      manager: 'binary' as const,
      version: '1.0.0',
      archive: 'https://example.com/agent',
      cmd: './agent'
    }
    const controller = new AbortController()
    serve(Buffer.from('#!/bin/sh\necho ok\n'))

    await expect(
      installBinaryAgent('example-agent', recipe, controller.signal, undefined, async () => {
        controller.abort(new Error('Installation cancelled'))
      })
    ).rejects.toThrow('Installation cancelled')
    expect(await fs.readdir(path.join(root, 'agents'))).toEqual([])
    await expect(fs.stat(path.join(root, 'bin'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('resolves registry Windows command separators to the extracted file', async () => {
    const zip = new JSZip()
    zip.file('dist-package/cursor-agent.cmd', Buffer.from('@echo ready'))
    serve(await zip.generateAsync({ type: 'nodebuffer' }))
    const entry = await installBinaryAgent(
      'example-agent',
      {
        manager: 'binary',
        version: '1.0.0',
        archive: 'https://example.com/windows.zip',
        cmd: './dist-package\\cursor-agent.cmd'
      },
      new AbortController().signal
    )
    const [bundle] = await fs.readdir(path.join(root, 'agents'))
    expect(
      await fs.readFile(path.join(root, 'agents', bundle, 'files', 'dist-package', 'cursor-agent.cmd'), 'utf8')
    ).toBe('@echo ready')
    expect(await fs.readFile(entry, 'utf8')).toContain('cursor-agent.cmd')
  })

  it('extracts safe relative Windows backslash zip entries while still rejecting zip-slip', async () => {
    const validZip = new JSZip()
    validZip.file('junie\\junie.exe', Buffer.from('MZ-junie'))
    serve(await validZip.generateAsync({ type: 'nodebuffer' }))
    const entry = await installBinaryAgent(
      'junie',
      {
        manager: 'binary',
        version: '4171.4.0',
        archive: 'https://example.com/junie.zip',
        cmd: './junie/junie.exe'
      },
      new AbortController().signal
    )
    const [bundle] = await fs.readdir(path.join(root, 'agents'))
    expect(await fs.readFile(path.join(root, 'agents', bundle, 'files', 'junie', 'junie.exe'), 'utf8')).toBe('MZ-junie')
    expect(await fs.readFile(entry, 'utf8')).toContain('junie.exe')

    for (const badEntry of ['..\\outside.exe', 'C:\\outside.exe', '\\\\server\\share\\outside.exe']) {
      const badZip = new JSZip()
      badZip.file(badEntry, Buffer.from('evil'))
      serve(await badZip.generateAsync({ type: 'nodebuffer' }))
      await expect(
        installBinaryAgent(
          'bad-agent',
          {
            manager: 'binary',
            version: '1.0.0',
            archive: 'https://example.com/bad.zip',
            cmd: './agent.exe'
          },
          new AbortController().signal
        )
      ).rejects.toThrow(/escapes|Invalid archive path|Unsafe zip entry/)
    }
  })

  it('never publishes an executable for a checksum mismatch', async () => {
    serve(Buffer.from('wrong archive'))
    await expect(
      installBinaryAgent(
        'example-agent',
        {
          manager: 'binary',
          version: '1.0.0',
          archive: 'https://example.com/agent',
          cmd: './agent',
          sha256: '0'.repeat(64)
        },
        new AbortController().signal
      )
    ).rejects.toThrow('SHA-256')
    expect(await fs.readdir(path.join(root, 'agents'))).toEqual([])
  })

  it('does not overwrite an existing command', async () => {
    await fs.mkdir(path.join(root, 'bin'))
    const entry = path.join(root, 'bin', process.platform === 'win32' ? 'example-agent.cmd' : 'example-agent')
    await fs.writeFile(entry, 'existing command')
    serve(Buffer.from('binary contents'))
    await expect(
      installBinaryAgent(
        'example-agent',
        {
          manager: 'binary',
          version: '1.0.0',
          archive: 'https://example.com/agent',
          cmd: './agent'
        },
        new AbortController().signal
      )
    ).rejects.toMatchObject({ code: 'EEXIST' })
    expect(await fs.readFile(entry, 'utf8')).toBe('existing command')
    expect(await fs.readdir(path.join(root, 'agents'))).toEqual([])
  })

  it('extracts tar.gz bundles and preserves nested executable paths', async () => {
    const source = path.join(root, 'source')
    await fs.mkdir(source)
    await fs.writeFile(path.join(source, 'agent'), '#!/bin/sh\necho ready\n')
    await fs.chmod(path.join(source, 'agent'), 0o755)
    const archive = path.join(root, 'archive.tgz')
    await tar.c({ cwd: source, file: archive, gzip: true }, ['agent'])
    serve(await fs.readFile(archive))
    const entry = await installBinaryAgent(
      'example-agent',
      {
        manager: 'binary',
        version: '1.0.0',
        archive: 'https://example.com/agent.tar.gz',
        cmd: './agent'
      },
      new AbortController().signal
    )
    if (process.platform !== 'win32') expect((await exec(entry)).stdout).toBe('ready\n')
  })

  it('extracts bzip2 tar distributions without requiring an external decompressor', async () => {
    serve(
      Buffer.from(
        'QlpoOTFBWSZTWRaa+J0AAHHbgMrQaALfgAAIfuHeMAgIIAB1EImgGgAM0geo2oJKgGgAAAAH3Uo2hAx1CEUc1MKY4YECGga82b5q+7s7tiExQCBLEFu1fiQSzMUHj3wazlxHJ8ZpGmC5/bEdXFG5ikH4u5IpwoSAtNfE6A==',
        'base64'
      )
    )
    const entry = await installBinaryAgent(
      'example-agent',
      {
        manager: 'binary',
        version: '1.0.0',
        archive: 'https://example.com/agent.tar.bz2',
        cmd: './agent'
      },
      new AbortController().signal
    )
    if (process.platform !== 'win32') expect((await exec(entry)).stdout).toBe('bzip-ready\n')
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The archive fixture uses POSIX symlinks.
  it.skipIf(process.platform === 'win32')(
    'rejects tar symlinks without publishing files outside the bundle',
    async () => {
      const source = path.join(root, 'source')
      await fs.mkdir(source)
      await fs.symlink('../../outside', path.join(source, 'escape'))
      const archive = path.join(root, 'unsafe.tgz')
      await tar.c({ cwd: source, file: archive, gzip: true }, ['escape'])
      serve(await fs.readFile(archive))
      await expect(
        installBinaryAgent(
          'example-agent',
          {
            manager: 'binary',
            version: '1.0.0',
            archive: 'https://example.com/agent.tar.gz',
            cmd: './escape'
          },
          new AbortController().signal
        )
      ).rejects.toThrow('Unsupported archive entry')
      expect(await fs.readdir(path.join(root, 'agents'))).toEqual([])
    }
  )

  it.each(['../../outside', '..\\..\\outside', 'C:\\outside', '\\\\server\\share'])(
    'rejects registry executable paths outside the extracted bundle: %s',
    async (cmd) => {
      serve(Buffer.from('binary contents'))
      await expect(
        installBinaryAgent(
          'example-agent',
          {
            manager: 'binary',
            version: '1.0.0',
            archive: 'https://example.com/agent',
            cmd
          },
          new AbortController().signal
        )
      ).rejects.toThrow(/escapes|Invalid archive path/)
      await expect(fs.stat(path.join(root, 'outside'))).rejects.toMatchObject({ code: 'ENOENT' })
    }
  )
})
