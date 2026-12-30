import path from 'node:path'
import { fileURLToPath } from 'node:url'

const renderer = fileURLToPath(new URL('../../src/renderer/', import.meta.url))
const model = 'components/chat/messages/tools/model/agentTurnDiffModel'
const service = 'services/agentDiff'
const parser = 'components/diff/diffParser'

function moduleId(file, source) {
  if (source === '@pierre/diffs') return source
  if (!source.startsWith('.') && !source.startsWith('@renderer/')) return
  const id = source.startsWith('.')
    ? path.posix.join(path.posix.dirname(file), source)
    : path.posix.normalize(source.slice(10))
  return id.replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '')
}

function guard(message, entries) {
  return {
    meta: { type: 'problem', schema: [], messages: { boundary: message } },
    create(context) {
      const file = path.relative(renderer, context.filename).split(path.sep).join('/')
      const restricted = entries.filter((entry) => !entry.owners.includes(file))
      if (!restricted.length) return {}
      function check(node, source, specifiers) {
        if (typeof source !== 'string' || node.importKind === 'type' || node.exportKind === 'type') return
        const id = moduleId(file, source)
        const entry = restricted.find((entry) => entry.modules.includes(id))
        if (!entry) return
        // Namespace and lazy imports expose every value in the module.
        if (
          specifiers &&
          !specifiers.some((spec) => {
            if (spec.importKind === 'type' || spec.exportKind === 'type') return false
            const name = spec.imported ?? (spec.type === 'ExportSpecifier' ? spec.local : undefined)
            return !name || entry.names.includes(name.name ?? name.value)
          })
        )
          return
        context.report({ node, messageId: 'boundary' })
      }
      return {
        ImportDeclaration(node) {
          check(node, node.source.value, node.specifiers)
        },
        ExportNamedDeclaration(node) {
          check(node, node.source?.value, node.specifiers)
        },
        ExportAllDeclaration(node) {
          check(node, node.source.value)
        },
        ImportExpression(node) {
          check(node, node.source.value)
        },
        CallExpression(node) {
          if (node.callee.type === 'Identifier' && node.callee.name === 'require') check(node, node.arguments[0]?.value)
        }
      }
    }
  }
}

const rules = {
  'no-direct-projection': guard('Read recorded edits through useToolChanges, useTurnChanges or useSessionChanges.', [
    {
      modules: [service, service + '/fileEdits'],
      names: ['projectFileEdits', 'getCanonicalDiffBlocks'],
      owners: [model + '.ts', 'hooks/agent/useToolChanges.ts', service + '/index.ts']
    }
  ]),
  'no-direct-stats': guard('Use the shared edit statistics from the session index.', [
    {
      modules: ['utils/diffStats'],
      names: ['getEditLineStats'],
      owners: [service + '/fileEdits.ts', 'workers/agentDiff.worker.ts']
    },
    { modules: [service + '/jobs'], names: ['statsLane'], owners: [service + '/fileEdits.ts'] }
  ]),
  'single-session-index': guard('Use the shared index from useSessionChangeIndex.', [
    {
      modules: [model],
      names: ['SessionChangeIndex'],
      owners: ['components/chat/messages/tools/model/useSessionChanges.ts']
    }
  ]),
  'no-session-rebuild': guard('Subscribe to the session index. Full session rebuilds are test helpers.', [
    { modules: [model], names: ['buildAgentSessionTurnDiffModel'], owners: [] }
  ]),
  'no-direct-parser': guard('Render through StyledDiffView so large diffs use the parser worker.', [
    {
      modules: [parser],
      names: ['buildFileDiffItems'],
      owners: ['components/diff/StyledDiffView.tsx', parser + '.worker.ts']
    },
    {
      modules: ['@pierre/diffs'],
      names: ['parsePatchFiles', 'parseDiffFromFile', 'parsePatchFile'],
      owners: [parser + '.ts']
    }
  ])
}

export const overrides = [
  {
    files: ['src/renderer/**/*.{ts,tsx,js,jsx,mts,mjs,cts,cjs}'],
    excludeFiles: ['src/renderer/**/__tests__/**', 'src/renderer/**/*.{test,spec}.*'],
    rules: Object.fromEntries(Object.keys(rules).map((name) => ['agent-diff/' + name, 'error']))
  }
]

export default { meta: { name: 'agent-diff' }, rules }
