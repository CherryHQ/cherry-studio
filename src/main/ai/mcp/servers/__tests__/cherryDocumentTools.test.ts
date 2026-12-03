import { mkdir, mkdtemp, readFile, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { Client } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MAX_FILE_SIZE_BYTES } from '@main/utils/downloadAsBase64'
import type * as PdfText from '@main/utils/pdfText'

const {
  extractPdfTextLayerMarkdownMock,
  formatFromExtensionMock,
  getPhysicalPathMock,
  inspectPdfTextMock,
  listAgentSessionAttachmentsMock,
  loggerErrorMock,
  loggerWarnMock,
  startTaskMock,
  toMarkdownBytesMock
} = vi.hoisted(() => ({
  extractPdfTextLayerMarkdownMock: vi.fn(),
  formatFromExtensionMock: vi.fn(),
  getPhysicalPathMock: vi.fn(),
  inspectPdfTextMock: vi.fn(),
  listAgentSessionAttachmentsMock: vi.fn(),
  loggerErrorMock: vi.fn(),
  loggerWarnMock: vi.fn(),
  startTaskMock: vi.fn(),
  toMarkdownBytesMock: vi.fn()
}))

vi.mock('@firecrawl/anydoc', () => ({
  formatFromExtension: formatFromExtensionMock,
  toMarkdownBytes: toMarkdownBytesMock
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ error: loggerErrorMock, warn: loggerWarnMock })
  }
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) => {
    if (name === 'FileManager') return { getPhysicalPath: getPhysicalPathMock }
    if (name === 'FileProcessingService') {
      return { startTask: startTaskMock }
    }
    return originalGet(name)
  })
  return result
})

vi.mock('@main/utils/pdfText', async (importOriginal) => ({
  ...(await importOriginal<typeof PdfText>()),
  extractPdfTextLayerMarkdown: extractPdfTextLayerMarkdownMock,
  inspectPdfText: inspectPdfTextMock
}))

vi.mock('@main/ai/messages/agentSessionAttachments', () => ({
  listAgentSessionAttachments: listAgentSessionAttachmentsMock
}))

const { registerDocumentTools } = await import('../cherryDocumentTools')
const { application } = await import('@application')

type Result = { isError?: boolean; content: Array<{ type: string; text?: string }> }
const roots: string[] = []
const clients: Client[] = []
let defaultDocumentProcessor: string

async function makeTools(additionalDirectoryNames: string[] = []) {
  const root = await mkdtemp(path.join(tmpdir(), 'cherry-to-markdown-'))
  roots.push(root)
  const workspacePath = path.join(root, 'workspace')
  const agentDataPath = path.join(root, 'agent-data')
  const additionalDirectories = additionalDirectoryNames.map((name) => path.join(root, name))
  await Promise.all([workspacePath, agentDataPath, ...additionalDirectories].map((directory) => mkdir(directory)))
  vi.mocked(application.getPath).mockImplementation((_key, filename) => path.join(root, filename ?? ''))
  const client = await connectMcpTestClient(() => {
    const server = new McpServer({ name: 'cherry-tools', version: '1.0.0' })
    registerDocumentTools(server, { agentDataPath, sessionId: 'session-1', workspacePath, additionalDirectories })
    return server
  })
  clients.push(client)
  const tools = {
    call: (args: { path: string }) => client.callTool({ name: 'to_markdown', arguments: args }) as Promise<Result>
  }
  return { agentDataPath, tools, workspacePath, additionalDirectories }
}

function textOf(result: Result): string {
  const part = result.content[0]
  return part.type === 'text' ? (part.text ?? '') : ''
}

describe('cherry-tools to_markdown', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    extractPdfTextLayerMarkdownMock.mockResolvedValue('Fallback PDF text layer')
    formatFromExtensionMock.mockReturnValue('docx')
    inspectPdfTextMock.mockResolvedValue({ pageCount: 2, hasTextlessPages: false })
    listAgentSessionAttachmentsMock.mockReturnValue([])
    defaultDocumentProcessor = 'local-document'
    startTaskMock.mockReset().mockImplementation(async ({ file, output, processorId }) => {
      const input = await readFile(file.path, 'utf-8')
      await writeFile(output.path, `# ${processorId ?? defaultDocumentProcessor}\n\n${input}`)
      return { task: { id: 'task-1' }, done: Promise.resolve({ status: 'completed' }) }
    })
  })

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()))
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  })

  it('writes converted Markdown to agent-private temp storage without returning its contents', async () => {
    const { agentDataPath, tools, workspacePath } = await makeTools()
    await writeFile(path.join(workspacePath, 'report.docx'), Buffer.from([1, 2, 3]))
    toMarkdownBytesMock.mockResolvedValue('# Secret title\n\nbody\n')

    const result = await tools.call({ path: 'report.docx' })
    const output = JSON.parse(textOf(result))

    expect(result.isError).toBeFalsy()
    expect(output).toEqual({
      path: expect.stringMatching(/\.md$/),
      chars: 20
    })
    expect(output.path).toContain(agentDataPath)
    expect(textOf(result)).not.toContain('Secret title')
    await expect(readFile(output.path, 'utf-8')).resolves.toBe('# Secret title\n\nbody')
    expect(formatFromExtensionMock).toHaveBeenCalledWith('.docx')
    expect(toMarkdownBytesMock).toHaveBeenCalledWith(Buffer.from([1, 2, 3]), 'docx')
  })

  it('converts a document in an additional workspace directory without a managed attachment', async () => {
    const { tools, additionalDirectories } = await makeTools(['secondary'])
    const source = path.join(additionalDirectories[0], 'report.docx')
    await writeFile(source, 'secondary document')
    toMarkdownBytesMock.mockResolvedValue('# Secondary document')

    const result = await tools.call({ path: source })

    expect(result.isError).toBeFalsy()
    await expect(readFile(JSON.parse(textOf(result)).path, 'utf-8')).resolves.toBe('# Secondary document')
    expect(toMarkdownBytesMock).toHaveBeenCalledWith(Buffer.from('secondary document'), 'docx')
  })

  // This tool is auto-approved, so an unauthorized path must fail before the converter runs.
  it('rejects sibling-prefix paths and symlink escapes from an additional directory', async () => {
    const { tools, additionalDirectories } = await makeTools(['secondary'])
    const sibling = `${additionalDirectories[0]}-private`
    await mkdir(sibling)
    const secret = path.join(sibling, 'secret.docx')
    await writeFile(secret, 'private document')
    const escape = path.join(additionalDirectories[0], 'escape')
    await symlink(sibling, escape, 'junction')

    for (const source of [secret, path.join(escape, 'secret.docx')]) {
      const result = await tools.call({ path: source })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('outside the workspace')
    }
    expect(toMarkdownBytesMock).not.toHaveBeenCalled()
  })

  it('rejects an absolute path outside every trusted root', async () => {
    const { tools, workspacePath } = await makeTools()
    const outside = path.join(path.dirname(workspacePath), 'outside.pdf')
    await writeFile(outside, Buffer.from([1, 2, 3]))

    const result = await tools.call({ path: outside })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('outside the workspace')
    expect(toMarkdownBytesMock).not.toHaveBeenCalled()
  })

  it('rejects relative traversal and symlinks that leave the workspace', async () => {
    const { tools, workspacePath } = await makeTools()
    const outsideDirectory = path.join(path.dirname(workspacePath), 'outside')
    await mkdir(outsideDirectory)
    const outside = path.join(outsideDirectory, 'report.docx')
    await writeFile(outside, 'document')
    await symlink(outsideDirectory, path.join(workspacePath, 'link'), 'junction')

    const traversal = await tools.call({ path: '../outside/report.docx' })
    const symlinkResult = await tools.call({ path: 'link/report.docx' })

    expect(traversal.isError).toBe(true)
    expect(symlinkResult.isError).toBe(true)
    expect(toMarkdownBytesMock).not.toHaveBeenCalled()
  })

  it('converts a managed file attached to the current session', async () => {
    const { tools, workspacePath } = await makeTools()
    const managed = path.join(path.dirname(workspacePath), 'managed-entry.pdf')
    const bytes = Buffer.from([1, 2, 3])
    await writeFile(managed, bytes)
    listAgentSessionAttachmentsMock.mockReturnValue([{ fileEntryId: 'entry-1', handle: 'a.pdf', displayName: 'a.pdf' }])
    getPhysicalPathMock.mockReturnValue(managed)
    formatFromExtensionMock.mockReturnValue('pdf')
    toMarkdownBytesMock.mockResolvedValue('# Converted report')

    const result = await tools.call({ path: managed })

    expect(result.isError).toBeFalsy()
    expect(toMarkdownBytesMock).toHaveBeenCalledWith(bytes, 'pdf')
  })

  it('converts the complete mixed PDF with the selected local document processor', async () => {
    const { tools, workspacePath } = await makeTools()
    await writeFile(path.join(workspacePath, 'mixed.pdf'), 'text and scan')
    inspectPdfTextMock.mockResolvedValue({ pageCount: 2, hasTextlessPages: true })

    const result = await tools.call({ path: 'mixed.pdf' })

    expect(result.isError).toBeFalsy()
    await expect(readFile(JSON.parse(textOf(result)).path, 'utf-8')).resolves.toBe('# local-document\n\ntext and scan')
  })

  it('converts successive scans directly with the selected remote document processor', async () => {
    const { tools, workspacePath } = await makeTools()
    toMarkdownBytesMock.mockRejectedValue(Object.assign(new Error('Scan needs OCR'), { code: 'needsOcr' }))
    defaultDocumentProcessor = 'mineru'

    for (const filename of ['first.pdf', 'second.pdf']) {
      await writeFile(path.join(workspacePath, filename), filename)
      const result = await tools.call({ path: filename })

      expect(result.isError).toBeFalsy()
      await expect(readFile(JSON.parse(textOf(result)).path, 'utf-8')).resolves.toBe(`# mineru\n\n${filename}`)
    }
  })

  it('rejects a managed file that is not attached to the current session', async () => {
    const { tools, workspacePath } = await makeTools()
    const managedDirectory = path.dirname(workspacePath)
    const mine = path.join(managedDirectory, 'mine.pdf')
    const someoneElses = path.join(managedDirectory, 'other-session.pdf')
    await Promise.all([writeFile(mine, 'a'), writeFile(someoneElses, 'b')])
    listAgentSessionAttachmentsMock.mockReturnValue([{ fileEntryId: 'entry-1', handle: 'a.pdf', displayName: 'a.pdf' }])
    getPhysicalPathMock.mockReturnValue(mine)

    // Sharing a parent directory with an authorized attachment must not authorize a sibling.
    const result = await tools.call({ path: someoneElses })

    expect(result.isError).toBe(true)
    expect(toMarkdownBytesMock).not.toHaveBeenCalled()
  })

  // A document the agent downloaded or wrote into its own data directory.
  it('converts a file inside the agent data directory', async () => {
    const { agentDataPath, tools } = await makeTools()
    const downloaded = path.join(agentDataPath, 'downloads', 'spec.pdf')
    await mkdir(path.dirname(downloaded), { recursive: true })
    await writeFile(downloaded, Buffer.from([9]))
    formatFromExtensionMock.mockReturnValue('pdf')
    toMarkdownBytesMock.mockResolvedValue('converted')

    const result = await tools.call({ path: downloaded })

    expect(result.isError).toBeFalsy()
  })

  it('enforces the file-size limit before reading an authorized file', async () => {
    const { tools, workspacePath } = await makeTools()
    const oversize = path.join(workspacePath, 'oversize.pdf')
    await writeFile(oversize, '')
    await truncate(oversize, MAX_FILE_SIZE_BYTES + 1)

    const result = await tools.call({ path: 'oversize.pdf' })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('byte limit')
    expect(toMarkdownBytesMock).not.toHaveBeenCalled()
  })

  it('returns an error instead of creating a file for blank conversion output', async () => {
    const { tools, workspacePath } = await makeTools()
    await writeFile(path.join(workspacePath, 'empty.pdf'), Buffer.from([1]))
    toMarkdownBytesMock.mockResolvedValue(' \n ')

    const result = await tools.call({ path: 'empty.pdf' })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('Document conversion produced no text')
  })

  it('removes stale Markdown outputs while preserving recent files', async () => {
    const { agentDataPath, tools, workspacePath } = await makeTools()
    const outputDirectory = path.join(agentDataPath, 'tmp', 'to-markdown')
    await mkdir(outputDirectory, { recursive: true })
    const stale = path.join(outputDirectory, 'stale.md')
    const recent = path.join(outputDirectory, 'recent.md')
    await Promise.all([writeFile(stale, 'old'), writeFile(recent, 'new')])
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
    await utimes(stale, old, old)
    await writeFile(path.join(workspacePath, 'report.docx'), Buffer.from([1]))
    toMarkdownBytesMock.mockResolvedValue('converted')

    await tools.call({ path: 'report.docx' })

    await expect(readFile(stale)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(recent, 'utf-8')).resolves.toBe('new')
  })

  it('falls back to the pdfjs text layer when anydoc rejects a text-layer PDF as malformed', async () => {
    const { tools, workspacePath } = await makeTools()
    const bytes = Buffer.from('%PDF-1.4 cnki')
    await writeFile(path.join(workspacePath, 'cnki.pdf'), bytes)
    formatFromExtensionMock.mockReturnValue('pdf')
    inspectPdfTextMock.mockResolvedValue({ pageCount: 8, hasTextlessPages: false })
    const message = "malformed document: couldn't parse input: invalid file trailer"
    toMarkdownBytesMock.mockRejectedValue(Object.assign(new Error(message), { code: 'malformed' }))
    extractPdfTextLayerMarkdownMock.mockResolvedValue('Page one text\n\nPage two text')

    const result = await tools.call({ path: 'cnki.pdf' })

    expect(result.isError).toBeFalsy()
    await expect(readFile(JSON.parse(textOf(result)).path, 'utf-8')).resolves.toBe('Page one text\n\nPage two text')
    expect(extractPdfTextLayerMarkdownMock).toHaveBeenCalledWith(bytes)
    expect(startTaskMock).not.toHaveBeenCalled()
    expect(loggerWarnMock).toHaveBeenCalledWith(expect.stringContaining(message))
  })

  it('does not fall back to the pdfjs text layer when anydoc rejects a PDF as encrypted', async () => {
    const { tools, workspacePath } = await makeTools()
    await writeFile(path.join(workspacePath, 'locked.pdf'), Buffer.from('%PDF-1.4 locked'))
    formatFromExtensionMock.mockReturnValue('pdf')
    inspectPdfTextMock.mockResolvedValue({ pageCount: 8, hasTextlessPages: false })
    toMarkdownBytesMock.mockRejectedValue(Object.assign(new Error('document is encrypted'), { code: 'encrypted' }))

    const result = await tools.call({ path: 'locked.pdf' })

    expect(result.isError).toBe(true)
    expect(extractPdfTextLayerMarkdownMock).not.toHaveBeenCalled()
    expect(startTaskMock).not.toHaveBeenCalled()
  })
})
