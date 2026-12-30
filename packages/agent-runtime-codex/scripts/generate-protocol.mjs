import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import {
  isImportDeclaration,
  isTypeAliasDeclaration,
  isTypeReferenceNode,
  isUnionTypeNode
} from '@typescript/native/ast/is'
import { API } from '@typescript/native/sync'

const methods = [
  'initialize',
  'model/list',
  'skills/list',
  'config/read',
  'thread/start',
  'thread/read',
  'thread/resume',
  'thread/unsubscribe',
  'thread/unarchive',
  'thread/fork',
  'thread/name/set',
  'thread/compact/start',
  'thread/revert',
  'thread/turns/list',
  'thread/goal/get',
  'thread/goal/set',
  'thread/goal/clear',
  'collaborationMode/list',
  'experimentalFeature/list',
  'turn/steer',
  'turn/start',
  'turn/interrupt',
  'review/start',
  'account/usage/read',
  'account/read',
  'account/rateLimits/read',
  'gitDiffToRemote',
  'command/exec',
  'mcpServerStatus/list'
]
const dir = mkdtempSync(join(tmpdir(), 'cherry-codex-schema-'))
const api = new API()
try {
  const version = execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim()
  execFileSync('codex', ['app-server', 'generate-ts', '--experimental', '--out', dir])
  const parse = (file) => api.createSourceFile(file, readFileSync(file, 'utf8'))
  const declarations = new Map()
  const seen = new Set()
  const v2Aliases = { 'v2/WebSearchAction.ts': ['WebSearchAction', 'WebSearchV2Action'] }
  function include(file) {
    if (seen.has(file)) return
    seen.add(file)
    const rel = file.slice(dir.length + 1).replace(/\\/g, '/')
    const alias = v2Aliases[rel]
    using parsed = parse(file)
    const source = parsed.sourceFile
    for (const node of source.statements) {
      if (isImportDeclaration(node)) include(resolve(dirname(file), node.moduleSpecifier.text + '.ts'))
      else if (isTypeAliasDeclaration(node)) {
        const rawName = node.name.text
        const name = alias && alias[0] === rawName ? alias[1] : rawName
        if (declarations.has(name)) throw new Error('Ambiguous protocol type ' + name)
        let printed = api.printer.printNode(node).replace(/\bnull(?: \| null)+\b/g, 'null')
        if (alias && alias[0] === rawName) {
          printed = printed.replace(new RegExp(`\\b${alias[0]}\\b`), alias[1])
        } else if (rel === 'WebSearchItem.ts') {
          printed = printed.replace(/\bWebSearchAction\b/g, 'WebSearchV2Action')
        }
        declarations.set(name, printed)
      }
    }
  }
  using requestFile = parse(join(dir, 'ClientRequest.ts'))
  const requests = requestFile.sourceFile
  const union = requests.statements.find((node) => isTypeAliasDeclaration(node) && node.name.text === 'ClientRequest')
  const imports = new Map(
    requests.statements
      .filter(isImportDeclaration)
      .flatMap((node) =>
        node.importClause.namedBindings.elements.map((item) => [item.name.text, node.moduleSpecifier.text])
      )
  )
  const entries = methods.map((method) => {
    const variant = union.type.types.find((variant) =>
      variant.members.some((field) => field.name.text === 'method' && field.type.literal.text === method)
    )
    if (!variant) throw new Error('Missing Codex method ' + method)
    const params = variant.members.find((field) => field.name.text === 'params')
    const type = isUnionTypeNode(params.type) ? params.type.types.find(isTypeReferenceNode) : params.type
    const name = type.typeName.text
    include(resolve(dir, imports.get(name) + '.ts'))
    return '  ' + JSON.stringify(method) + ': ' + name
  })
  const serverResponses = {
    'item/commandExecution/requestApproval': 'CommandExecutionRequestApprovalResponse',
    'item/fileChange/requestApproval': 'FileChangeRequestApprovalResponse',
    'item/permissions/requestApproval': 'PermissionsRequestApprovalResponse',
    'item/tool/requestUserInput': 'ToolRequestUserInputResponse',
    'mcpServer/elicitation/request': 'McpServerElicitationRequestResponse'
  }
  for (const response of Object.values(serverResponses)) include(join(dir, 'v2', response + '.ts'))
  include(join(dir, 'v2', 'ThreadItem.ts'))
  const header = '// Generated from ' + version + ' with scripts/generate-protocol.mjs.\n'
  const result =
    header +
    [...declarations.values()].join('\n\n') +
    "\n\nexport type CodexToolThreadItem = Extract<\n  ThreadItem,\n  {\n    type:\n      | 'commandExecution'\n      | 'fileChange'\n      | 'mcpToolCall'\n      | 'dynamicToolCall'\n      | 'collabAgentToolCall'\n      | 'subAgentActivity'\n      | 'webSearch'\n      | 'imageView'\n      | 'imageGeneration'\n  }\n>\n" +
    '\nexport interface CodexRequestParams {\n' +
    entries.join('\n') +
    '\n}\n\nexport interface CodexServerReplies {\n' +
    Object.entries(serverResponses)
      .map(([method, type]) => '  ' + JSON.stringify(method) + ': ' + type)
      .join('\n') +
    '\n}\n'
  writeFileSync(new URL('../src/protocol.ts', import.meta.url), result)
} finally {
  api.close()
  rmSync(dir, { recursive: true, force: true })
}
