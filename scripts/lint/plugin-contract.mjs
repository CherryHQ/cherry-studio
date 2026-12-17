import { globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parse } from '@typescript-eslint/parser'

const root = fileURLToPath(new URL('../..', import.meta.url))
let owners

function signature(node) {
  const fields = node.type === 'TSInterfaceDeclaration' ? node.body.body : node.typeAnnotation?.members
  if (!fields || fields.length < 3 || fields.some((field) => field.type !== 'TSPropertySignature' || !field.key.name))
    return
  return fields
    .map((field) => field.key.name + (field.optional ? '?' : '') + ':' + field.typeAnnotation?.typeAnnotation.type)
    .sort()
    .join(',')
}

function protocolOwners() {
  if (owners) return owners
  owners = new Map()
  for (const file of globSync('packages/protocol/src/**/*.ts', { cwd: root })) {
    const { body } = parse(readFileSync(path.join(root, file), 'utf8'))
    for (const statement of body) {
      const declaration = statement.declaration
      if (!declaration?.id) continue
      const key = signature(declaration)
      if (key) owners.set(key, declaration.id.name)
    }
  }
  return owners
}

const legacyClients = new Set(['AgentClient', 'useAgentClient', 'asAgentClient', 'AgentClientProvider', 'UiApi'])
const retiredFlatHosts = new Set(['AgentHost', 'WorkspaceHost', 'PluginHost'])
const ownedContracts = /^(?:HostApi|[A-Z]\w*Host)Contract$/
const clientFactories = new Set([
  'createPluginCommands',
  'createPluginApi',
  'createAgentApi',
  'createWorkspaceApi',
  'createFilesApi'
])

const domainAgnosticHostInfra = new Set([
  'src/main/services/plugins/PluginRegistryService.ts',
  'src/main/services/plugins/serverPluginApi.ts',
  'src/main/ipc/handlers/plugin.ts',
  'src/renderer/services/plugins/PluginApiService.ts',
  'src/renderer/services/plugins/hostApiTransport.ts'
])

const hostIpcChannels = new Set(['plugin.host.call', 'plugin.host.cancel', 'plugin.host.progress'])

function propertyValue(object, key) {
  return object?.properties?.find((prop) => prop.type === 'Property' && (prop.key.name ?? prop.key.value) === key)
    ?.value
}

function isDomainAgnosticHostFile(file) {
  if (domainAgnosticHostInfra.has(file)) return true
  return file.startsWith('src/main/services/plugins/host/') && file !== 'src/main/services/plugins/host/hostApi.ts'
}

function isStrictTypedHostApiFile(file) {
  return (
    file.startsWith('packages/plugin-sdk/src/api/') ||
    file.startsWith('src/main/services/plugins/host/') ||
    /^src\/main\/(?:ai|features|services)\/.*PluginApi\.ts$/.test(file) ||
    file === 'src/renderer/services/plugins/PluginApiService.ts' ||
    file === 'src/renderer/services/plugins/hostApiTransport.ts'
  )
}

function isBusinessDomainImport(file, spec) {
  if (file === 'src/main/services/plugins/PluginRegistryService.ts' && spec === '@data/services/PluginStorageService') {
    return false
  }
  if (
    /^@(?:main\/ai|main\/features\/(?!plugins(?:\/|$))[^/]+|main\/data|data|renderer\/data|renderer\/hooks|shared\/ai)(?:\/|$)/.test(
      spec
    ) ||
    spec.startsWith('@shared/data/api/schemas/') ||
    /^@shared\/ipc\/schemas\/(?:agent|ai)(?:\/|$)/.test(spec)
  ) {
    return true
  }
  if (spec.startsWith('.')) {
    const target = path.posix.join(path.posix.dirname(file), spec)
    return /^src\/(?:main\/ai|main\/features\/(?!plugins(?:\/|$))[^/]+|main\/data|renderer\/data|renderer\/hooks|shared\/ai|shared\/data\/api\/schemas)(?:\/|$)/.test(
      target
    )
  }
  return false
}

export const overrides = [
  {
    files: [
      'src/shared/**/*.{ts,tsx}',
      'src/{main,renderer}/services/plugins/**/*.{ts,tsx}',
      'src/main/{ai,features,services}/**/*PluginApi.ts',
      'packages/plugin-sdk/src/**/*.{ts,tsx}',
      'plugins/*/src/**/*.{ts,tsx}'
    ],
    excludeFiles: ['**/__tests__/**', '**/*.test.*'],
    rules: { 'plugin-contract/client-owner': 'error' }
  },
  {
    files: ['plugins/*/src/**/*.{ts,tsx}', 'packages/plugin-sdk/src/**/*.{ts,tsx}'],
    excludeFiles: ['**/__tests__/**', '**/*.test.*'],
    rules: { 'plugin-contract/contract-owner': 'error' }
  },
  {
    files: [
      'packages/plugin-sdk/src/api/**/*.ts',
      'src/main/services/plugins/**/*.{ts,tsx}',
      'src/main/ipc/handlers/plugin.ts',
      'src/main/{ai,features,services}/**/*PluginApi.ts',
      'src/renderer/**/*.{ts,tsx}'
    ],
    excludeFiles: ['**/__tests__/**', '**/*.test.*'],
    rules: { 'plugin-contract/host-boundary': 'error' }
  }
]

export default {
  meta: { name: 'plugin-contract' },
  rules: {
    'client-owner': {
      meta: { type: 'problem', schema: [] },
      create(context) {
        const file = path.relative(root, context.filename).split(path.sep).join('/')
        const api = file.startsWith('packages/plugin-sdk/src/api/')
        const sdk = file.startsWith('packages/plugin-sdk/src/')
        function checkName(id) {
          if (!id) return
          if (sdk && legacyClients.has(id.name))
            context.report({
              node: id,
              message: 'Use the scoped domain API. Keep client compatibility aliases out of the SDK.'
            })
          if (retiredFlatHosts.has(id.name))
            context.report({
              node: id,
              message: 'Do not reintroduce flat Host interfaces. Derive calls from typed HostApiTransport contracts.'
            })
          if (!api && ownedContracts.test(id.name))
            context.report({
              node: id,
              message: 'Define Host API domain contracts once under packages/plugin-sdk/src/api.'
            })
          if (
            !api &&
            (clientFactories.has(id.name) || id.name === 'PluginCommandTransport' || id.name === 'PluginCommands')
          )
            context.report({
              node: id,
              message:
                'Implement domain clients in plugin-sdk/src/api. Host adapters supply a typed HostApiTransport to createPluginApi.'
            })
        }
        return {
          FunctionDeclaration(node) {
            checkName(node.id)
          },
          VariableDeclarator(node) {
            checkName(node.id)
          },
          TSInterfaceDeclaration(node) {
            checkName(node.id)
          },
          TSTypeAliasDeclaration(node) {
            checkName(node.id)
          },
          ExportSpecifier(node) {
            checkName(node.exported)
          },
          ObjectExpression(node) {
            if (api) return
            const agent = propertyValue(node, 'agent')
            if (propertyValue(node, 'workspace') && propertyValue(agent, 'sessions') && propertyValue(agent, 'turns')) {
              context.report({
                node,
                message:
                  'Assemble agent and workspace clients in plugin-sdk/src/api. Pass a typed HostApiTransport to createPluginApi.'
              })
            }
          }
        }
      }
    },
    'contract-owner': {
      meta: { type: 'problem', schema: [] },
      create(context) {
        const file = path.relative(root, context.filename).split(path.sep).join('/')
        const plugin = file.match(/^plugins\/([^/]+)\/src\//)?.[1]
        const api = file.startsWith('packages/plugin-sdk/src/api/')
        function checkType(node) {
          const key = signature(node)
          const owner = key && protocolOwners().get(key)
          if (owner)
            context.report({
              node,
              message: `Reuse the public ${owner} contract through the SDK instead of copying its fields.`
            })
        }
        function checkSource({ source }) {
          const spec = source?.value
          if (typeof spec !== 'string') return
          if (api) {
            const target = spec.startsWith('.') ? path.posix.join(path.posix.dirname(file), spec) : ''
            if (
              !/^packages\/plugin-sdk\/src\/(api|shared)(?:\/|$)/.test(target) &&
              !spec.startsWith('@cherrystudio/protocol/domain/')
            ) {
              context.report({
                node: source,
                message: 'Host API contracts may only depend on API, shared primitives and protocol domain types.'
              })
            }
            return
          }
          if (!plugin) return
          const outside =
            spec.startsWith('.') &&
            !path.resolve(root, path.dirname(file), spec).startsWith(path.join(root, 'plugins', plugin) + path.sep)
          if (
            outside ||
            /^@(?:renderer|main|shared|preload|application|data|cherrystudio\/protocol)(?:\/|$)/.test(spec) ||
            /^@pierre\/diffs(?:\/|$)/.test(spec) ||
            /^@cherrystudio\/plugin-(?!sdk(?:\/|$))[^/]+(?!(?:\/contract)?$)(?:\/.*)?$/.test(spec)
          ) {
            context.report({
              node: source,
              message: 'Use public plugin contracts or the host DiffView. Do not reach into other implementations.'
            })
          }
        }
        return {
          TSInterfaceDeclaration: checkType,
          TSTypeAliasDeclaration: checkType,
          ImportDeclaration: checkSource,
          ExportNamedDeclaration: checkSource,
          ExportAllDeclaration: checkSource,
          ImportExpression: checkSource,
          TSImportType(node) {
            checkSource({ source: node.source ?? node.parameter ?? node.argument?.literal })
          },
          Literal(node) {
            if (
              plugin &&
              typeof node.value === 'string' &&
              /^builtin\.[\w-]+$/.test(node.value) &&
              node.value !== 'builtin.' + plugin
            )
              context.report({ node, message: 'Import the provider identity from its owning plugin contract.' })
          }
        }
      }
    },
    'host-boundary': {
      meta: { type: 'problem', schema: [] },
      create(context) {
        const file = path.relative(root, context.filename).split(path.sep).join('/')
        const domainAgnostic = isDomainAgnosticHostFile(file)
        const isDomainPluginApi = /^src\/main\/(?:ai|features|services)\/.*PluginApi\.ts$/.test(file)
        const strictTyped = isStrictTypedHostApiFile(file)
        const isRenderer = file.startsWith('src/renderer/')
        const isHostIpcTransport = file === 'src/renderer/services/plugins/hostApiTransport.ts'
        const canCallWire =
          file === 'src/main/services/plugins/host/ipcTransport.ts' ||
          file === 'src/main/services/plugins/host/runtime.ts'
        const isSdkApiRoot = file === 'packages/plugin-sdk/src/api/index.ts'

        function checkSource({ source }) {
          const spec = source?.value
          if (typeof spec !== 'string') return
          if (domainAgnostic && isBusinessDomainImport(file, spec)) {
            context.report({
              node: source,
              message:
                'Keep plugin host runtime, transport, registry, and IPC plumbing independent of concrete host business domains.'
            })
          }
          if (isDomainPluginApi && /^@shared\/ipc\/schemas(?:\/|$)/.test(spec)) {
            context.report({
              node: source,
              message: 'Define domain Host API input schemas directly instead of deriving contracts from IPC schemas.'
            })
          }
        }

        return {
          ImportDeclaration: checkSource,
          ExportNamedDeclaration: checkSource,
          ExportAllDeclaration: checkSource,
          ImportExpression: checkSource,
          TSImportType(node) {
            checkSource({ source: node.source ?? node.parameter ?? node.argument?.literal })
          },
          TSAsExpression(node) {
            if (
              strictTyped &&
              (node.typeAnnotation.type === 'TSNeverKeyword' ||
                (node.expression.type === 'TSAsExpression' &&
                  node.expression.typeAnnotation.type === 'TSUnknownKeyword'))
            ) {
              context.report({
                node,
                message:
                  'Preserve the declared Host API operation type. Do not bypass it with a double assertion or never.'
              })
            }
          },
          TSAnyKeyword(node) {
            if (strictTyped) {
              context.report({
                node,
                message: 'Avoid `any` in Host API contracts, runtime, transports, and domain handlers.'
              })
            }
          },
          MemberExpression(node) {
            if (
              isSdkApiRoot &&
              !node.computed &&
              node.object.type === 'Identifier' &&
              node.object.name === 'window' &&
              node.property.type === 'Identifier' &&
              node.property.name === 'sessions'
            ) {
              context.report({
                node,
                message: 'Keep SDK API root domain-level; do not reach into `sessions` internals.'
              })
            }
          },
          CallExpression(node) {
            if (
              isRenderer &&
              !isHostIpcTransport &&
              node.arguments[0]?.type === 'Literal' &&
              typeof node.arguments[0].value === 'string' &&
              hostIpcChannels.has(node.arguments[0].value)
            ) {
              context.report({
                node: node.arguments[0],
                message:
                  'Route renderer Host API calls through createIpcHostApiTransport instead of untyped `plugin.host.*` IPC paths.'
              })
            }
            if (
              !canCallWire &&
              node.callee.type === 'MemberExpression' &&
              !node.callee.computed &&
              node.callee.property.type === 'Identifier' &&
              node.callee.property.name === 'invokeWire'
            ) {
              context.report({
                node: node.callee.property,
                message: 'Only the host IPC dispatcher may call invokeWire. Use the typed transport elsewhere.'
              })
            }
          }
        }
      }
    }
  }
}
