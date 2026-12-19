import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { Client } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { setupTestDatabase } from '@test-helpers/db'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { net } from 'electron'
import JSZip from 'jszip'
import { PDFDocument } from 'pdf-lib'
import { validate as isUuid } from 'uuid'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { jobService } from '@data/services/JobService'
import { JobManager } from '@main/core/job/JobManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { isWinArm64 } from '@main/core/platform'
import { SchedulerService } from '@main/core/scheduler/SchedulerService'
import { FileProcessingService } from '@main/features/fileProcessing/FileProcessingService'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { registerDocumentTools } from '../cherryDocumentTools'

vi.mock('@firecrawl/anydoc', () => ({
  formatFromExtension: (extension: string) => extension.slice(1),
  toMarkdownBytes: async () => '# Local'
}))

const markdown = '# MinerU result'
const uploadUrl = 'https://mineru.oss-cn-shanghai.aliyuncs.com/input.pdf'
const zipUrl = 'https://cdn-mineru.openxlab.org.cn/result.zip'
const fetchMock = vi.mocked(net.fetch)

async function pdf(text?: string) {
  const document = await PDFDocument.create()
  const page = document.addPage()
  if (text) page.drawText(text)
  return document.save()
}

function batchDataId() {
  const [url, request] = fetchMock.mock.calls[0]
  expect(url).toMatch(/\/api\/v4\/file-urls\/batch$/)
  expect(request?.method).toBe('POST')
  return JSON.parse(String(request?.body)).files[0].data_id
}

function remoteJobs() {
  return jobService.list({ type: ['file-processing.remote-poll'] })
}

describe('to_markdown with MinerU as default processor', () => {
  setupTestDatabase()
  let root: string
  let workspacePath: string
  let client: Client
  let scheduler: SchedulerService
  let jobManager: JobManager
  let service: FileProcessingService

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'cherry-mineru-'))
    workspacePath = path.join(root, 'workspace')
    const agentDataPath = path.join(root, 'agent-data')
    await Promise.all([mkdir(workspacePath), mkdir(agentDataPath)])
    vi.mocked(application.getPath).mockImplementation((_key, filename) => path.join(root, filename ?? ''))
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.file_processing.default_document_to_markdown', 'mineru')
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.file_processing.overrides', {
      mineru: { apiKeys: ['test-key'] }
    })

    BaseService.resetInstances()
    scheduler = new SchedulerService()
    jobManager = new JobManager()
    service = new FileProcessingService()
    MockApplicationUtils.setService('SchedulerService', scheduler)
    MockApplicationUtils.setService('JobManager', jobManager)
    MockApplicationUtils.setService('FileProcessingService', service)
    await scheduler._doInit()
    await jobManager._doInit()
    await service._doInit()

    client = await connectMcpTestClient(() => {
      const server = new McpServer({ name: 'cherry-tools', version: '1.0.0' })
      registerDocumentTools(server, { agentDataPath, sessionId: 'session-1', workspacePath })
      return server
    })

    const zip = await new JSZip()
      .file('full.md', markdown + '![](images/a.png)')
      .file('images/a.png', 'image')
      .generateAsync({ type: 'arraybuffer' })
    fetchMock
      .mockReset()
      .mockResolvedValueOnce(Response.json({ code: 0, data: { batch_id: 'batch-123', file_urls: [uploadUrl] } }))
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(
        Response.json({
          code: 0,
          data: { batch_id: 'batch-123', extract_result: [{ state: 'done', full_zip_url: zipUrl }] }
        })
      )
      .mockResolvedValueOnce(new Response(zip, { headers: { 'Content-Type': 'application/zip' } }))
  })

  afterEach(async () => {
    jobManager.cancelMany({ type: 'file-processing.remote-poll' }, 'test cleanup')
    await jobManager._doStop()
    await scheduler._doStop()
    await client.close()
    MockApplicationUtils.resetServices()
    MockMainPreferenceServiceUtils.resetMocks()
    MockMainCacheServiceUtils.resetMocks()
    vi.mocked(application.getPath).mockReset()
    fetchMock.mockReset()
    await rm(root, { recursive: true, force: true })
  })

  async function convert(filename: string, bytes: Uint8Array) {
    await writeFile(path.join(workspacePath, filename), bytes)
    const result = await client.callTool({ name: 'to_markdown', arguments: { path: filename } })
    const [part] = result.content
    const text = part.type === 'text' ? part.text : ''
    expect(result.isError, `${text} (net.fetch calls: ${fetchMock.mock.calls.length})`).toBeFalsy()
    const output = JSON.parse(text)
    const content = await readFile(output.path, 'utf8')
    expect(output).toEqual({ path: expect.stringMatching(/\.md$/), chars: content.length })
    return { output, content }
  }

  it('converts a textless PDF with a generated data_id and polls by batch ID', async () => {
    const { output, content } = await convert('scan.pdf', await pdf())
    const assets = '.' + path.basename(output.path, '.md') + '.assets'
    expect(content).toBe(markdown + '![](' + assets + '/a.png)')
    expect(await readFile(path.join(path.dirname(output.path), assets, 'a.png'), 'utf8')).toBe('image')

    expect(isUuid(batchDataId())).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/v4\/extract-results\/batch\/batch-123$/),
      expect.objectContaining({ method: 'GET' })
    )
    const jobs = remoteJobs()
    expect(jobs).toMatchObject([{ status: 'completed', input: { processorId: 'mineru' } }])
    expect(jobs[0].input).not.toHaveProperty('context')
  })

  it('preserves the caller data_id in the batch request and job input', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.file_processing.overrides', {
      mineru: {
        apiKeys: ['test-key'],
        capabilities: {
          document_to_markdown: {
            modelId: 'vlm',
            isOcr: true,
            enableFormula: false,
            enableTable: false,
            language: 'en',
            pageRanges: '1-3',
            extraFormats: ['latex']
          }
        }
      }
    })
    const input = AbsoluteFilePathSchema.parse(path.join(workspacePath, 'item.pdf'))
    const output = AbsoluteFilePathSchema.parse(path.join(root, 'item.md'))
    await writeFile(input, await pdf())
    const { done } = await service.startTask({
      feature: 'document_to_markdown',
      processorId: 'mineru',
      context: { dataId: 'kb-item-001' },
      file: { kind: 'path', path: input },
      output: { kind: 'path', path: output }
    })
    expect(await done).toMatchObject({ status: 'completed' })
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      files: [{ name: 'item.pdf', data_id: 'kb-item-001', is_ocr: true, page_ranges: '1-3' }],
      model_version: 'vlm',
      enable_formula: false,
      enable_table: false,
      language: 'en',
      extra_formats: ['latex']
    })
    expect(remoteJobs()).toMatchObject([{ input: { context: { dataId: 'kb-item-001' } } }])
    expect(await readFile(output, 'utf8')).toBe(markdown + '![](.item.assets/a.png)')
  })

  it.skipIf(isWinArm64).each(['text.pdf', 'report.docx'])('converts %s locally', async (filename) => {
    const { content } = await convert(
      filename,
      filename.endsWith('.pdf') ? await pdf('Text layer') : Buffer.from('docx')
    )
    expect(fetchMock).not.toHaveBeenCalled()
    expect(remoteJobs()).toHaveLength(0)
    expect(content).toBe('# Local')
  })
})
