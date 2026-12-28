export const overrides = [
  {
    files: ['src/**/*.{ts,tsx}'],
    excludeFiles: ['src/main/services/file/tree/**', 'src/**/__tests__/**', 'src/**/__mocks__/**', 'src/**/*.test.*'],
    rules: {
      'filepath-brand/no-as-filepath': process.env.CI ? 'error' : 'warn'
    }
  }
]

export default {
  meta: { name: 'filepath-brand' },
  rules: {
    'no-as-filepath': {
      meta: {
        type: 'problem',
        docs: {
          description:
            'Disallow `as AbsoluteFilePath` / `as CanonicalFilePath` casts. Both are Zod-derived brands: AbsoluteFilePath asserts shape validation (absolute path, no null bytes), CanonicalFilePath additionally asserts the byte-faithful lexical form backing the dedup key. Forging either bypasses its validation. Construct via AbsoluteFilePathSchema.parse() / canonicalizeFilePath().',
          recommended: true
        },
        messages: {
          noAsFilePath:
            "`as AbsoluteFilePath` forges the brand, skipping AbsoluteFilePathSchema's absolute-path validation. Build it with AbsoluteFilePathSchema.parse(value) instead. If this is a deliberate raw-path regime, move it under an exempted path or justify with an eslint-disable + reason.",
          noAsCanonicalFilePath:
            '`as CanonicalFilePath` forges the brand, skipping canonicalization — a non-canonical value silently becomes a ghost-duplicate dedup key. Build it with canonicalizeFilePath(value) instead, or justify the sanctioned producer with an eslint-disable + reason.'
        }
      },
      create(context) {
        // Matches both `x as T` (TSAsExpression) and `<T>x` (TSTypeAssertion).
        // Limitation: name-based, so an aliased import (`import { AbsoluteFilePath as AFP }`
        // then `x as AFP`) is not caught — aliasing a brand solely to forge it is not a
        // real-world pattern, and resolving aliases would require full scope analysis.
        function checkAssertion(node) {
          const ann = node.typeAnnotation
          if (ann?.type !== 'TSTypeReference' || ann.typeName?.type !== 'Identifier') return
          if (ann.typeName.name === 'AbsoluteFilePath') {
            context.report({ node, messageId: 'noAsFilePath' })
          } else if (ann.typeName.name === 'CanonicalFilePath') {
            context.report({ node, messageId: 'noAsCanonicalFilePath' })
          }
        }
        return {
          TSAsExpression: checkAssertion,
          TSTypeAssertion: checkAssertion
        }
      }
    }
  }
}
