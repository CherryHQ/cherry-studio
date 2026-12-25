/** Protocol types mirroring `@typescript/native/schemas/contentmapper.schema.json`. */

export type PositionEncoding = 'utf-8' | 'utf-16'

export const SpanMapKind = {
  Verbatim: 0,
  Atom: 1,
  Alias: 2
} as const

export type SpanMapKindValue = (typeof SpanMapKind)[keyof typeof SpanMapKind]

export type SpanMapSegment =
  | [virtualStart: number, virtualLength: number, originalStart: number, originalLength: number, kind: SpanMapKindValue]
  | [
      virtualStart: number,
      virtualLength: number,
      originalStart: number,
      originalLength: number,
      kind: SpanMapKindValue,
      features: number
    ]

export const DiagnosticDirectivePolicy = {
  Ignore: 0,
  Expect: 1
} as const

export type DiagnosticDirectivePolicyValue = (typeof DiagnosticDirectivePolicy)[keyof typeof DiagnosticDirectivePolicy]

export interface UnusedExpectDirectiveDiagnostic {
  code: number
  messageText: string
}

export type MappedDiagnosticDirective =
  | [
      originalStart: number,
      originalLength: number,
      virtualStart: number,
      virtualEnd: number,
      policy: DiagnosticDirectivePolicyValue
    ]
  | [
      originalStart: number,
      originalLength: number,
      virtualStart: number,
      virtualEnd: number,
      policy: DiagnosticDirectivePolicyValue,
      unusedExpectDirectiveIndex: number
    ]

export interface DiagnosticDirectives {
  unusedExpectDirectiveDiagnostics: UnusedExpectDirectiveDiagnostic[]
  directives: MappedDiagnosticDirective[]
}

export interface MapperDiagnostic {
  messageText: string
  start: number
  length: number
  code: number
}

export interface MappedOutput {
  text: string
  extension: '.js' | '.jsx' | '.mjs' | '.cjs' | '.ts' | '.tsx' | '.mts' | '.cts' | '.json'
  mappings?: SpanMapSegment[] | null
  diagnosticDirectives?: DiagnosticDirectives
}

export type SupplementalOutput = MappedOutput

export interface TransformResult extends MappedOutput {
  diagnostics?: MapperDiagnostic[]
  supplemental?: SupplementalOutput[]
}

export interface InitializeParams {
  locale?: string
  positionEncodings: PositionEncoding[]
}

export interface InitializeResult {
  positionEncoding: PositionEncoding
  diagnosticSource: string
}

export interface OptionDiagnosticResult {
  path: Array<string | number>
  messageText: string
  code: number
}

export interface MapperProjectOptions {
  budgetsPath?: string
  invariantRegistryInterface?: string
  governedGlobs?: string[]
  excludedGlobs?: string[]
}

export interface OpenProjectParams {
  configFileName: string
  projectHandle: string
  options?: unknown
  compilerOptions: Record<string, unknown>
}

export interface OpenProjectResult {
  configIdentity?: string
  watchedFiles?: string[]
  optionDiagnostics?: OptionDiagnosticResult[]
}

export interface CloseProjectParams {
  projectHandle: string
}

export interface TransformParams {
  fileName: string
  content: string
  projectHandle: string
}

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: string | number
  method: string
  params?: unknown
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

export const CHERRY_DOCS_DIAGNOSTIC_SOURCE = 'cherry-docs'

export const CherryDocsCode = {
  UnusedBadExample: 9001,
  MalformedRef: 9002,
  MalformedInvariant: 9003,
  MalformedTypeEquiv: 9004,
  WordBudgetExceeded: 9005,
  InvalidOptionsOrBudgets: 9006,
  MissingPath: 9007,
  UnmappableCodeFence: 9008
} as const
