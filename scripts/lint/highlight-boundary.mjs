export const overrides = [
  {
    files: ['src/renderer/**/*.{ts,tsx}', 'packages/ui/src/**/*.{ts,tsx}'],
    excludeFiles: [
      'packages/ui/src/lib/code-highlight/**',
      'packages/ui/src/code-highlight.ts',
      'packages/ui/src/lib/code-block/**',
      'packages/ui/src/code-block.ts'
    ],
    rules: { 'highlight-boundary/public-entry': 'error' }
  },
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    excludeFiles: [
      'src/renderer/components/diff/**',
      'src/renderer/components/FileEditor.tsx',
      'src/renderer/utils/pierreCodeTheme.ts',
      'src/renderer/workers/fileEditor.worker.ts',
      'src/renderer/**/__tests__/**',
      'src/renderer/**/*.test.{ts,tsx}'
    ],
    rules: { 'highlight-boundary/pierre-diff-entry': 'error' }
  }
]

function isDirectPierreImport(source) {
  return typeof source === 'string' && (source === '@pierre/diffs' || source.startsWith('@pierre/diffs/'))
}

export default {
  meta: { name: 'highlight-boundary' },
  rules: {
    'public-entry': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          private: 'Import highlighting APIs through @cherrystudio/ui/code-highlight or @cherrystudio/ui/code-block.'
        }
      },
      create(context) {
        return {
          ImportDeclaration(node) {
            if (typeof node.source.value === 'string' && /lib\/(code-highlight|code-block)/.test(node.source.value))
              context.report({ node, messageId: 'private' })
          }
        }
      }
    },
    'pierre-diff-entry': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          direct:
            'Import diff rendering through @renderer/components/diff/StyledDiffView instead of importing @pierre/diffs directly.'
        }
      },
      create(context) {
        const checkSource = (node, sourceNode) => {
          if (sourceNode && isDirectPierreImport(sourceNode.value)) {
            context.report({ node, messageId: 'direct' })
          }
        }
        return {
          ImportDeclaration(node) {
            checkSource(node, node.source)
          },
          ImportExpression(node) {
            if (node.source?.type === 'Literal') {
              checkSource(node, node.source)
            }
          },
          ExportNamedDeclaration(node) {
            checkSource(node, node.source)
          },
          ExportAllDeclaration(node) {
            checkSource(node, node.source)
          }
        }
      }
    }
  }
}
