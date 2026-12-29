import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { MockApplicationUtils } from '@test-mocks/main/application'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { serializeError } from '@main/ai/utils/serializeError'
import { t } from '@main/i18n'
import type { CherryMessagePart } from '@shared/data/types/message'
import { createScheduledRunReportPart } from '@shared/data/types/uiParts'
import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { acpContent } from '../acp/acpContent'
import { localContent } from '../localContent'
import type { AgentRuntimeUserInput } from '../types'

const managedFiles = vi.hoisted(() => ({ getById: vi.fn(), read: vi.fn(), getPhysicalPath: vi.fn() }))
const heifRendition = vi.hoisted(() => ({ getRendition: vi.fn() }))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({ FileManager: managedFiles, HeifRenditionService: heifRendition } as never)
})

function userInput(parts: CherryMessagePart[], context?: CherryMessagePart[]): AgentRuntimeUserInput {
  return {
    message: { id: 'msg-1', data: { parts } },
    context
  } as unknown as AgentRuntimeUserInput
}

describe('localContent and acpContent', () => {
  let cwd: string
  let pngBytes: Buffer

  beforeEach(async () => {
    MockApplicationUtils.setService('FileManager', managedFiles)
    MockApplicationUtils.setService('HeifRenditionService', heifRendition)
    managedFiles.getById.mockReset().mockResolvedValue({ ext: '.png' })
    managedFiles.read.mockReset()
    managedFiles.getPhysicalPath.mockReset()
    heifRendition.getRendition.mockReset()
    cwd = await mkdtemp(path.join(tmpdir(), 'local-content-test-'))
    pngBytes = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#112233' } })
      .png()
      .toBuffer()
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  describe('localContent', () => {
    // A local Agent relaying a task run's report gets the same host framing as built-in runtimes.
    it('frames a session delivery with its host-authored envelope', async () => {
      const scheduledRun = { taskId: 'task-1', runId: 'run-1', firedAt: '2026-12-14T08:00:00.000Z' }
      const result = await localContent(
        {
          message: {
            id: 'report-1',
            data: { parts: [createScheduledRunReportPart({ ...scheduledRun, report: 'PR #12 needs your review.' })] },
            delivery: {
              sender: { agentId: 'agent-a', sessionId: 'run-session' },
              receiver: { agentId: 'agent-a', sessionId: 'bound' },
              inReplyTo: null,
              outcome: null,
              scheduledRun
            }
          }
        } as unknown as AgentRuntimeUserInput,
        false
      )

      expect(result).toHaveLength(1)
      const [block] = result
      expect(block.type === 'text' && block.text).toMatch(/^\[SECURITY NOTICE:[\s\S]*SCHEDULED TASK REPORT/)
      expect(block.type === 'text' && block.text).toContain('PR #12 needs your review.')
    })

    it('sends both Attached files path and native image block for local images when images=true', async () => {
      const imagePath = path.join(cwd, 'shot.png')
      await writeFile(imagePath, pngBytes)

      const result = await localContent(
        userInput([
          { type: 'text', text: 'Inspect this screenshot' },
          { type: 'file', mediaType: 'image/png', url: pathToFileURL(imagePath).href, filename: 'shot.png' }
        ]),
        true
      )

      expect(result).toHaveLength(2)
      expect(result[0]).toEqual({
        type: 'text',
        text: `Inspect this screenshot\n\nAttached files (read them with your tools using these absolute paths):\n- "shot.png": ${imagePath}`
      })
      expect(result[1]).toEqual({
        type: 'image',
        mimeType: 'image/png',
        data: pngBytes.toString('base64')
      })
      expect('uri' in result[1]).toBe(false)
    })

    it('retries the inline when the attachment write is still in flight (#26967)', async () => {
      managedFiles.read
        .mockRejectedValueOnce(new Error('ENOENT: entry write still in flight'))
        .mockResolvedValue({ content: pngBytes.toString('base64'), mime: 'image/png' })

      const result = await localContent(
        userInput([
          { type: 'text', text: 'look' },
          {
            type: 'file',
            mediaType: 'image/png',
            url: '',
            filename: 'paste.png',
            providerMetadata: { cherry: { fileEntryId: 'entry-paste' } }
          }
        ]),
        true
      )

      expect(result).toEqual([
        { type: 'text', text: 'look' },
        { type: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') }
      ])
      expect(managedFiles.read).toHaveBeenCalledTimes(2)
    })

    it('still fails the turn when the attachment never becomes readable (#26967)', async () => {
      managedFiles.read.mockRejectedValue(new Error('ENOENT: entry missing'))

      await expect(
        localContent(
          userInput([
            { type: 'text', text: 'look' },
            {
              type: 'file',
              mediaType: 'image/png',
              url: '',
              filename: 'paste.png',
              providerMetadata: { cherry: { fileEntryId: 'entry-missing' } }
            }
          ]),
          true
        )
      ).rejects.toThrow(t('agent.session.attachment.unavailable', { name: 'paste.png' }))
      // 1 initial attempt + 3 backoff retries
      expect(managedFiles.read).toHaveBeenCalledTimes(4)
    }, 10_000)

    it('sends non-image file:// and managed fileEntryId attachments with original filename and physical path', async () => {
      const externalPath = path.join(cwd, 'notes.md')
      const managedPath = path.join(cwd, 'uuid-123.bin')
      await writeFile(externalPath, '# Notes')
      await writeFile(managedPath, 'managed payload')
      managedFiles.getPhysicalPath.mockReturnValue(managedPath)

      const result = await localContent(
        userInput([
          { type: 'text', text: 'Check files' },
          { type: 'file', mediaType: 'text/markdown', url: pathToFileURL(externalPath).href, filename: 'notes.md' },
          {
            type: 'file',
            mediaType: 'application/octet-stream',
            url: 'file:///stale/path.bin',
            filename: 'report.pdf',
            providerMetadata: { cherry: { fileEntryId: 'entry-1' } }
          }
        ]),
        true
      )

      expect(result).toEqual([
        {
          type: 'text',
          text:
            `Check files\n\nAttached files (read them with your tools using these absolute paths):\n` +
            `- "notes.md": ${externalPath}\n` +
            `- "report.pdf": ${managedPath}`
        }
      ])
    })

    it('degrades local images to Attached files path when images=false', async () => {
      const imagePath = path.join(cwd, 'photo.png')
      await writeFile(imagePath, pngBytes)

      const result = await localContent(
        userInput([
          { type: 'text', text: 'Resize this' },
          { type: 'file', mediaType: 'image/png', url: pathToFileURL(imagePath).href, filename: 'photo.png' }
        ]),
        false
      )

      expect(result).toEqual([
        {
          type: 'text',
          text: `Resize this\n\nAttached files (read them with your tools using these absolute paths):\n- "photo.png": ${imagePath}`
        }
      ])
    })

    it('degrades un-inlinable local images (e.g. corrupt raster image) to Attached files path when images=true', async () => {
      const corruptPath = path.join(cwd, 'corrupt.png')
      await writeFile(corruptPath, Buffer.from('not-a-decodable-png'))

      const result = await localContent(
        userInput([
          { type: 'file', mediaType: 'image/png', url: pathToFileURL(corruptPath).href, filename: 'corrupt.png' }
        ]),
        true
      )

      expect(result).toEqual([
        {
          type: 'text',
          text: `Attached files (read them with your tools using these absolute paths):\n- "corrupt.png": ${corruptPath}`
        }
      ])
    })

    it('degrades local HEIC files to Attached files path when images=false without invoking decoder', async () => {
      const heicPath = path.join(cwd, 'photo.heic')
      await writeFile(heicPath, Buffer.from('heic-bytes'))

      const result = await localContent(
        userInput([
          { type: 'text', text: 'Inspect this' },
          { type: 'file', mediaType: 'image/heic', url: pathToFileURL(heicPath).href, filename: 'photo.heic' }
        ]),
        false
      )

      expect(result).toEqual([
        {
          type: 'text',
          text: `Inspect this\n\nAttached files (read them with your tools using these absolute paths):\n- "photo.heic": ${heicPath}`
        }
      ])
      expect(heifRendition.getRendition).not.toHaveBeenCalled()
    })

    it.each([fileErrorCodes.HEIF_TOO_LARGE, fileErrorCodes.HEIF_UNAVAILABLE, fileErrorCodes.HEIF_TIMEOUT])(
      'falls back immediately to local path on terminal HEIF error %s when images=true',
      async (code) => {
        const heicPath = path.join(cwd, 'big.heic')
        await writeFile(heicPath, Buffer.from('heic-bytes'))
        heifRendition.getRendition.mockRejectedValue(new IpcError(code))

        const result = await localContent(
          userInput([
            { type: 'file', mediaType: 'image/heic', url: pathToFileURL(heicPath).href, filename: 'big.heic' }
          ]),
          true
        )

        expect(result).toEqual([
          {
            type: 'text',
            text: `Attached files (read them with your tools using these absolute paths):\n- "big.heic": ${heicPath}`
          }
        ])
        expect(heifRendition.getRendition).toHaveBeenCalledTimes(1)
      }
    )

    it('retries corrupt HEIC conversion and falls back to local path for file:// and managed entries', async () => {
      const heicPath = path.join(cwd, 'bad.heic')
      await writeFile(heicPath, Buffer.from('not-a-heic'))
      heifRendition.getRendition.mockRejectedValue(new IpcError(fileErrorCodes.HEIF_INVALID))

      const externalResult = await localContent(
        userInput([{ type: 'file', mediaType: 'image/heic', url: pathToFileURL(heicPath).href, filename: 'bad.heic' }]),
        true
      )
      expect(externalResult).toEqual([
        {
          type: 'text',
          text: `Attached files (read them with your tools using these absolute paths):\n- "bad.heic": ${heicPath}`
        }
      ])
      // 1 initial attempt + 3 backoff retries
      expect(heifRendition.getRendition).toHaveBeenCalledTimes(4)

      heifRendition.getRendition.mockClear()
      managedFiles.getById.mockResolvedValue({ ext: 'heic' })
      managedFiles.getPhysicalPath.mockReturnValue(heicPath)

      const managedResult = await localContent(
        userInput([
          {
            type: 'file',
            mediaType: 'image/heic',
            url: '',
            filename: 'bad.heic',
            providerMetadata: { cherry: { fileEntryId: 'entry-heic' } }
          }
        ]),
        true
      )
      expect(managedResult).toEqual([
        {
          type: 'text',
          text: `Attached files (read them with your tools using these absolute paths):\n- "bad.heic": ${heicPath}`
        }
      ])
      expect(heifRendition.getRendition).toHaveBeenCalledTimes(4)
    }, 10_000)

    it('rejects inline-only failing data: HEIC images when no local path exists', async () => {
      heifRendition.getRendition.mockRejectedValue(new IpcError(fileErrorCodes.HEIF_TOO_LARGE))

      await expect(
        localContent(
          userInput([
            {
              type: 'file',
              mediaType: 'image/heic',
              url: `data:image/heic;base64,${Buffer.from('heic').toString('base64')}`,
              filename: 'inline.heic'
            }
          ]),
          true
        )
      ).rejects.toThrow(t('agent.session.attachment.unavailable', { name: 'inline.heic' }))
      expect(heifRendition.getRendition).toHaveBeenCalledTimes(1)
    })

    it('rejects inline-only data: images when images=false', async () => {
      await expect(
        localContent(
          userInput([
            { type: 'file', mediaType: 'image/png', url: `data:image/png;base64,${pngBytes.toString('base64')}` }
          ]),
          false
        )
      ).rejects.toThrow(t('agent.session.attachment.image_unsupported'))
    })

    it('serializes unreadable inline images as local attachment failures', async () => {
      const result = localContent(
        userInput([{ type: 'file', filename: 'image.png', mediaType: 'image/png', url: 'data:image/png;base64,AAA' }]),
        true
      )
      await expect(result.catch(serializeError)).resolves.toMatchObject({
        errorSource: 'local',
        message: t('agent.session.attachment.unavailable', { name: 'image.png' })
      })
    })

    it('rejects missing files and directories', async () => {
      const missing = path.join(cwd, 'missing.txt')
      await expect(
        localContent(
          userInput([
            { type: 'file', mediaType: 'text/plain', url: pathToFileURL(missing).href, filename: 'missing.txt' }
          ]),
          true
        )
      ).rejects.toThrow('missing.txt')

      await expect(
        localContent(
          userInput([{ type: 'file', mediaType: 'text/plain', url: pathToFileURL(cwd).href, filename: 'dir' }]),
          true
        )
      ).rejects.toThrow('dir')
    })

    it('skips data-knowledge-scope and keeps usable history when an earlier file is gone', async () => {
      const ctxPath = path.join(cwd, 'ctx.txt')
      await writeFile(ctxPath, 'context')

      const result = await localContent(
        userInput(
          [
            { type: 'data-knowledge-scope', data: { knowledgeBaseIds: ['kb-1'] } } as unknown as CherryMessagePart,
            { type: 'text', text: 'Current question' }
          ],
          [
            { type: 'text', text: 'Prior turn' },
            {
              type: 'file',
              mediaType: 'text/plain',
              url: pathToFileURL(path.join(cwd, 'notes.txt')).href,
              filename: 'notes.txt'
            },
            { type: 'file', mediaType: 'text/plain', url: pathToFileURL(ctxPath).href, filename: 'ctx.txt' }
          ]
        ),
        true
      )

      expect(result).toEqual([
        {
          type: 'text',
          text:
            `Prior turn\nUnavailable historical attachment: "notes.txt"\nCurrent question\n\n` +
            `Attached files (read them with your tools using these absolute paths):\n- "ctx.txt": ${ctxPath}`
        }
      ])
    })
  })

  describe('acpContent', () => {
    it('tolerates unavailable media only in history, even when the same file is attached again', async () => {
      const file = {
        type: 'file' as const,
        mediaType: 'image/png',
        filename: 'old.png',
        url: pathToFileURL(path.join(cwd, 'old.png')).href
      }
      const capabilities = { image: true, audio: false, embeddedContext: false }
      await expect(acpContent(userInput([{ type: 'text', text: 'Continue' }], [file]), capabilities)).resolves.toEqual([
        { type: 'text', text: 'Unavailable historical attachment: "old.png"\nContinue' }
      ])
      await expect(acpContent(userInput([file], [file]), { ...capabilities, image: false })).rejects.toThrow('old.png')
    })

    it('sends Attached files path and image block with file:// uri when image capability is enabled', async () => {
      const imagePath = path.join(cwd, 'diagram.png')
      await writeFile(imagePath, pngBytes)

      const result = await acpContent(
        userInput([
          { type: 'text', text: 'Edit diagram' },
          { type: 'file', mediaType: 'image/png', url: pathToFileURL(imagePath).href, filename: 'diagram.png' }
        ]),
        { image: true, audio: false, embeddedContext: true }
      )

      expect(result).toEqual([
        {
          type: 'text',
          text: `Edit diagram\n\nAttached files (read them with your tools using these absolute paths):\n- "diagram.png": ${imagePath}`
        },
        {
          type: 'image',
          mimeType: 'image/png',
          data: pngBytes.toString('base64'),
          uri: pathToFileURL(imagePath).href
        }
      ])
    })

    it('sends Attached files path and audio block when audio capability is enabled', async () => {
      const audioPath = path.join(cwd, 'voice.wav')
      await writeFile(audioPath, Buffer.from('audio-bytes'))

      const result = await acpContent(
        userInput([
          { type: 'text', text: 'Transcribe this' },
          { type: 'file', mediaType: 'audio/wav', url: pathToFileURL(audioPath).href, filename: 'voice.wav' }
        ]),
        { image: false, audio: true, embeddedContext: false }
      )

      expect(result).toEqual([
        {
          type: 'text',
          text: `Transcribe this\n\nAttached files (read them with your tools using these absolute paths):\n- "voice.wav": ${audioPath}`
        },
        {
          type: 'audio',
          mimeType: 'audio/wav',
          data: Buffer.from('audio-bytes').toString('base64')
        }
      ])
    })

    it.each([true, false])(
      'sends non-media files as Attached files text paths when embeddedContext=%s (no resource or resource_link)',
      async (embeddedContext) => {
        const utf8Path = path.join(cwd, 'readme.txt')
        const pdfPath = path.join(cwd, 'doc.pdf')
        const gbkPath = path.join(cwd, 'gbk.txt')
        await writeFile(utf8Path, 'hello')
        await writeFile(pdfPath, Buffer.from([0, 255, 128, 37, 80, 68, 70]))
        await writeFile(gbkPath, Buffer.from('c4e3bac3', 'hex'))

        const result = await acpContent(
          userInput([
            { type: 'text', text: 'Read all three' },
            { type: 'file', mediaType: 'text/plain', url: pathToFileURL(utf8Path).href, filename: 'readme.txt' },
            { type: 'file', mediaType: 'application/pdf', url: pathToFileURL(pdfPath).href, filename: 'doc.pdf' },
            { type: 'file', mediaType: 'text/plain', url: pathToFileURL(gbkPath).href, filename: 'gbk.txt' }
          ]),
          { image: false, audio: false, embeddedContext }
        )

        expect(result).toEqual([
          {
            type: 'text',
            text:
              `Read all three\n\nAttached files (read them with your tools using these absolute paths):\n` +
              `- "readme.txt": ${utf8Path}\n` +
              `- "doc.pdf": ${pdfPath}\n` +
              `- "gbk.txt": ${gbkPath}`
          }
        ])
      }
    )

    it('degrades local image and audio to Attached files paths when capabilities are disabled', async () => {
      const imagePath = path.join(cwd, 'pic.png')
      const audioPath = path.join(cwd, 'clip.wav')
      await writeFile(imagePath, pngBytes)
      await writeFile(audioPath, Buffer.from('audio'))

      const result = await acpContent(
        userInput([
          { type: 'file', mediaType: 'image/png', url: pathToFileURL(imagePath).href, filename: 'pic.png' },
          { type: 'file', mediaType: 'audio/wav', url: pathToFileURL(audioPath).href, filename: 'clip.wav' }
        ]),
        { image: false, audio: false, embeddedContext: true }
      )

      expect(result).toEqual([
        {
          type: 'text',
          text:
            `Attached files (read them with your tools using these absolute paths):\n` +
            `- "pic.png": ${imagePath}\n` +
            `- "clip.wav": ${audioPath}`
        }
      ])
    })

    it('rejects inline-only image/audio when capability is false, and rejects missing media files', async () => {
      await expect(
        acpContent(userInput([{ type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,aW1hZ2U=' }]), {
          image: false,
          audio: false,
          embeddedContext: false
        })
      ).rejects.toThrow(t('agent.session.attachment.image_unsupported'))

      await expect(
        acpContent(userInput([{ type: 'file', mediaType: 'audio/wav', url: 'data:audio/wav;base64,YXVkaW8=' }]), {
          image: false,
          audio: false,
          embeddedContext: false
        })
      ).rejects.toThrow(t('agent.session.attachment.audio_unsupported'))

      const missingImg = path.join(cwd, 'missing.png')
      await expect(
        acpContent(
          userInput([
            { type: 'file', mediaType: 'image/png', url: pathToFileURL(missingImg).href, filename: 'missing.png' }
          ]),
          { image: true, audio: false, embeddedContext: false }
        )
      ).rejects.toThrow('missing.png')

      const missingAudio = path.join(cwd, 'missing.wav')
      await expect(
        acpContent(
          userInput([
            { type: 'file', mediaType: 'audio/wav', url: pathToFileURL(missingAudio).href, filename: 'missing.wav' }
          ]),
          { image: false, audio: false, embeddedContext: false }
        )
      ).rejects.toThrow('missing.wav')
    })
  })
})
