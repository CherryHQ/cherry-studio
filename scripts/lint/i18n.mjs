export const overrides = [
  {
    files: ['**/*.{ts,tsx,js,jsx}'],
    rules: {
      'i18n/no-template-in-t': 'warn'
    }
  }
]

export default {
  meta: { name: 'i18n' },
  rules: {
    'no-template-in-t': {
      meta: {
        type: 'problem',
        docs: {
          description: '⚠️ Avoid template literals in t() — they make rendering output unpredictable',
          recommended: true
        },
        messages: {
          noTemplateInT: '⚠️ Avoid template literals in t() — they make rendering output unpredictable'
        }
      },
      create(context) {
        return {
          CallExpression(node) {
            const { callee, arguments: args } = node
            const isTFunction =
              (callee.type === 'Identifier' && callee.name === 't') ||
              (callee.type === 'MemberExpression' &&
                callee.property.type === 'Identifier' &&
                callee.property.name === 't')

            if (isTFunction && args[0]?.type === 'TemplateLiteral') {
              context.report({
                node: args[0],
                messageId: 'noTemplateInT'
              })
            }
          }
        }
      }
    }
  }
}
