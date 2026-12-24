const RAW_MESSAGE_WRITE_METHODS = new Set([
  'saveMessage',
  'saveMessagesTx',
  'saveMessageTx',
  'saveCompletedMessageParts',
  'replaceMessageParts'
])

const BRANDED_PARTS_TYPES = new Set(['PersistedMessageParts'])

const RAW_MESSAGE_TABLES = /\b(?:agent_session_message(?:_part)?|agent_session_tool_output)\b/

function memberName(node) {
  if (!node || node.type !== 'MemberExpression') return undefined
  if (!node.computed && node.property.type === 'Identifier') return node.property.name
  if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') {
    return node.property.value
  }
  return undefined
}

function identifierName(node) {
  return node?.type === 'Identifier' ? node.name : undefined
}

function referencesTypeName(node, names, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return false
  seen.add(node)
  if (node.type === 'TSTypeReference') {
    const name =
      node.typeName?.type === 'Identifier'
        ? node.typeName.name
        : node.typeName?.type === 'TSQualifiedName'
          ? node.typeName.right?.name
          : undefined
    if (name && names.has(name)) return true
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent') continue
    if (Array.isArray(value)) {
      if (value.some((item) => referencesTypeName(item, names, seen))) return true
    } else if (value && typeof value === 'object' && value.type && referencesTypeName(value, names, seen)) {
      return true
    }
  }
  return false
}

function templateText(template) {
  return template.quasis.map((quasi) => quasi.value.raw).join('?')
}

export default {
  meta: { name: 'tool-media' },
  rules: {
    'no-raw-message-write': {
      meta: {
        type: 'problem',
        schema: [],
        docs: {
          description:
            'Require all persisted message writes to go through AgentSessionMessageWriter instead of raw AgentSessionMessageService write methods.'
        },
        messages: {
          rawWrite:
            'Do not call `{{name}}` directly. Use AgentSessionMessageWriter so tool-media externalization is scheduled or required before persistence.'
        }
      },
      create({ report }) {
        return {
          CallExpression(node) {
            const name = memberName(node.callee)
            if (!name || !RAW_MESSAGE_WRITE_METHODS.has(name)) return
            report({ node, messageId: 'rawWrite', data: { name } })
          }
        }
      }
    },
    'no-persisted-parts-cast': {
      meta: {
        type: 'problem',
        schema: [],
        docs: {
          description: 'Disallow forging PersistedMessageParts outside the persistence writer.'
        },
        messages: {
          cast: 'Do not cast to PersistedMessageParts. Create it through AgentSessionMessageWriter.'
        }
      },
      create({ report }) {
        const check = (node) => {
          if (referencesTypeName(node.typeAnnotation, BRANDED_PARTS_TYPES)) report({ node, messageId: 'cast' })
        }
        return {
          TSAsExpression: check,
          TSTypeAssertion: check
        }
      }
    },
    'no-raw-message-table-sql': {
      meta: {
        type: 'problem',
        schema: [],
        docs: {
          description: 'Disallow raw SQL against agent-session message tables outside the data services that own them.'
        },
        messages: {
          rawSql:
            'Do not query `agent_session_message*` / `agent_session_tool_output` with raw SQL here. Add a method on AgentSessionMessageService instead.'
        }
      },
      create({ report }) {
        return {
          TaggedTemplateExpression(node) {
            if (identifierName(node.tag) !== 'sql') return
            if (RAW_MESSAGE_TABLES.test(templateText(node.quasi))) report({ node, messageId: 'rawSql' })
          },
          CallExpression(node) {
            if (identifierName(node.callee) === 'sql') return
            if (node.callee?.type !== 'MemberExpression' || memberName(node.callee) !== 'raw') return
            if (identifierName(node.callee.object) !== 'sql') return
            const first = node.arguments[0]
            if (first?.type === 'Literal' && typeof first.value === 'string' && RAW_MESSAGE_TABLES.test(first.value)) {
              report({ node, messageId: 'rawSql' })
            }
          }
        }
      }
    }
  }
}

const TEST_EXCLUDES = ['**/__tests__/**', '**/__mocks__/**', '**/*.test.*']
const INTERNAL_WRITER = 'src/main/ai/agentSession/persistence/AgentSessionMessageWriter.ts'

export const overrides = [
  {
    files: ['src/main/**/*.{ts,tsx}'],
    excludeFiles: [...TEST_EXCLUDES, 'src/main/data/services/AgentSessionMessageService.ts', INTERNAL_WRITER],
    rules: {
      'tool-media/no-raw-message-write': 'error'
    }
  },
  {
    files: ['src/main/**/*.{ts,tsx}'],
    excludeFiles: [...TEST_EXCLUDES, INTERNAL_WRITER],
    rules: {
      'tool-media/no-persisted-parts-cast': 'error'
    }
  },
  {
    files: ['src/main/**/*.{ts,tsx}'],
    excludeFiles: [...TEST_EXCLUDES, 'src/main/data/**'],
    rules: {
      'tool-media/no-raw-message-table-sql': 'error'
    }
  }
]
