import * as path from 'node:path'

import { loadBudgets, type DocBudgetsConfig } from '../budgets'
import { transformMarkdown } from '../transform'
import {
  CHERRY_DOCS_DIAGNOSTIC_SOURCE,
  CherryDocsCode,
  type CloseProjectParams,
  type InitializeParams,
  type InitializeResult,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type MapperProjectOptions,
  type OpenProjectParams,
  type OpenProjectResult,
  type OptionDiagnosticResult,
  type TransformParams,
  type TransformResult
} from './types'

interface ProjectState {
  repoRoot: string
  budgets: DocBudgetsConfig
  invariantRegistryInterface: string
}

export class DocsMapperServer {
  private readonly projects = new Map<string, ProjectState>()

  handleRequest(req: JsonRpcRequest): JsonRpcResponse {
    try {
      switch (req.method) {
        case 'initialize':
          return { jsonrpc: '2.0', id: req.id, result: this.initialize(req.params as InitializeParams) }
        case 'openProject':
          return { jsonrpc: '2.0', id: req.id, result: this.openProject(req.params as OpenProjectParams) }
        case 'transform':
          return { jsonrpc: '2.0', id: req.id, result: this.transform(req.params as TransformParams) }
        case 'closeProject':
          return { jsonrpc: '2.0', id: req.id, result: this.closeProject(req.params as CloseProjectParams) }
        default:
          return {
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32601, message: `Method not found: ${req.method}` }
          }
      }
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) }
      }
    }
  }

  initialize(params: InitializeParams): InitializeResult {
    const positionEncoding = params.positionEncodings.includes('utf-16') ? 'utf-16' : 'utf-8'
    return {
      positionEncoding,
      diagnosticSource: CHERRY_DOCS_DIAGNOSTIC_SOURCE
    }
  }

  openProject(params: OpenProjectParams): OpenProjectResult {
    const repoRoot = params.configFileName ? path.dirname(path.resolve(params.configFileName)) : process.cwd()
    const optionDiagnostics: OptionDiagnosticResult[] = []
    let budgetsPath: string | undefined
    let invariantRegistryInterface = 'CherryInvariantRegistry'

    if (params.options !== undefined && params.options !== null) {
      if (typeof params.options !== 'object' || Array.isArray(params.options)) {
        optionDiagnostics.push({
          path: [],
          code: CherryDocsCode.InvalidOptionsOrBudgets,
          messageText: 'docs-content-mapper options must be an object'
        })
      } else {
        const opts = params.options as MapperProjectOptions
        if (opts.budgetsPath !== undefined) {
          if (typeof opts.budgetsPath !== 'string' || opts.budgetsPath.trim() === '') {
            optionDiagnostics.push({
              path: ['budgetsPath'],
              code: CherryDocsCode.InvalidOptionsOrBudgets,
              messageText: 'options.budgetsPath must be a non-empty string'
            })
          } else {
            budgetsPath = opts.budgetsPath
          }
        }
        if (opts.invariantRegistryInterface !== undefined) {
          if (
            typeof opts.invariantRegistryInterface !== 'string' ||
            !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(opts.invariantRegistryInterface)
          ) {
            optionDiagnostics.push({
              path: ['invariantRegistryInterface'],
              code: CherryDocsCode.InvalidOptionsOrBudgets,
              messageText: 'options.invariantRegistryInterface must be a valid TypeScript identifier'
            })
          } else {
            invariantRegistryInterface = opts.invariantRegistryInterface
          }
        }
      }
    }

    const loaded = loadBudgets(repoRoot, budgetsPath)
    if (loaded.error) {
      optionDiagnostics.push({
        path: ['budgetsPath'],
        code: CherryDocsCode.InvalidOptionsOrBudgets,
        messageText: loaded.error
      })
    }

    this.projects.set(params.projectHandle, {
      repoRoot,
      budgets: loaded.config,
      invariantRegistryInterface
    })

    return {
      configIdentity: loaded.configIdentity,
      ...(loaded.filePath ? { watchedFiles: [loaded.filePath] } : {}),
      ...(optionDiagnostics.length > 0 ? { optionDiagnostics } : {})
    }
  }

  transform(params: TransformParams): TransformResult {
    const project = this.projects.get(params.projectHandle)
    const repoRoot = project?.repoRoot ?? process.cwd()
    return transformMarkdown({
      repoRoot,
      fileName: params.fileName,
      content: params.content,
      budgets: project?.budgets,
      invariantRegistryInterface: project?.invariantRegistryInterface
    })
  }

  closeProject(params: CloseProjectParams): null {
    this.projects.delete(params.projectHandle)
    return null
  }
}

export function encodeRpcMessage(payload: unknown): Buffer {
  const json = JSON.stringify(payload)
  const body = Buffer.from(json, 'utf8')
  const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii')
  return Buffer.concat([header, body])
}

export function runStdioRpcServer(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout
): DocsMapperServer {
  const server = new DocsMapperServer()
  let buffer = Buffer.alloc(0)

  input.on('data', (chunk: Buffer | string) => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    buffer = Buffer.concat([buffer, bytes])

    while (true) {
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) break
      const headerText = buffer.subarray(0, headerEnd).toString('ascii')
      const match = /Content-Length:\s*(\d+)/iu.exec(headerText)
      if (!match?.[1]) {
        buffer = buffer.subarray(headerEnd + 4)
        continue
      }
      const contentLength = Number(match[1])
      const bodyStart = headerEnd + 4
      if (buffer.length < bodyStart + contentLength) break

      const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8')
      buffer = buffer.subarray(bodyStart + contentLength)

      const request = JSON.parse(bodyText) as JsonRpcRequest
      const response = server.handleRequest(request)
      output.write(encodeRpcMessage(response))
    }
  })

  return server
}
