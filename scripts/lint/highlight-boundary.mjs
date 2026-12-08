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
  }
]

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
    }
  }
}
