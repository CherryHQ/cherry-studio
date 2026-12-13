export const overrides = [
  {
    files: [
      'src/shared/data/cache/cacheSchemas.ts',
      'src/shared/data/preference/preferenceSchemas.ts',
      'src/main/core/paths/pathRegistry.ts',
      // IPC route/event keys — whole dir so future domains are auto-enforced (see ipc-schema-guide.md).
      'src/shared/ipc/schemas/**/*.ts'
    ],
    rules: {
      'data-schema-key/valid-key': 'error'
    }
  }
]

export default {
  meta: { name: 'data-schema-key' },
  rules: {
    'valid-key': {
      meta: {
        type: 'problem',
        docs: {
          description:
            'Enforce schema key naming convention: namespace.sub.key_name (template placeholders treated as literal strings)',
          recommended: true
        },
        messages: {
          invalidKey:
            'Schema key "{{key}}" must follow format: namespace.sub.key_name (e.g., app.user.avatar, scroll.position.${id}). Template ${xxx} is treated as a literal string segment.',
          invalidTemplateVar: 'Template variable in "{{key}}" must be a valid identifier (e.g., ${id}, ${topicId}).'
        }
      },
      create(context) {
        /**
         * Validates a schema key for correct naming convention.
         *
         * Both fixed keys and template keys must follow the same pattern:
         * - Lowercase segments separated by dots
         * - Each segment: starts with letter, contains letters/numbers/underscores
         * - At least two segments (must have at least one dot)
         *
         * Template keys: ${xxx} placeholders are treated as literal string segments.
         * Example valid: 'scroll.position.${id}', 'entity.cache.${type}_${id}'
         * Example invalid: 'cache:${type}' (colon not allowed), '${id}' (no dot)
         *
         * @param {string} key - The schema key to validate
         * @returns {{ valid: boolean, error?: 'invalidKey' | 'invalidTemplateVar' }}
         */
        function validateKey(key) {
          // Check if key contains template placeholders
          const hasTemplate = key.includes('${')

          if (hasTemplate) {
            // Validate template variable names first
            const templateVarPattern = /\$\{([^}]*)\}/g
            let match
            while ((match = templateVarPattern.exec(key)) !== null) {
              const varName = match[1]
              // Variable must be a valid identifier: start with letter, contain only alphanumeric and underscore
              if (!varName || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(varName)) {
                return { valid: false, error: 'invalidTemplateVar' }
              }
            }

            // Replace template placeholders with a valid segment marker
            // Use 'x' as placeholder since it's a valid segment character
            const keyWithoutTemplates = key.replace(/\$\{[^}]+\}/g, 'x')

            // Template key must follow the same pattern as fixed keys
            // when ${xxx} is treated as a literal string
            const fixedKeyPattern = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/
            if (!fixedKeyPattern.test(keyWithoutTemplates)) {
              return { valid: false, error: 'invalidKey' }
            }

            return { valid: true }
          } else {
            // Fixed key validation: standard dot-separated format
            const fixedKeyPattern = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/
            if (!fixedKeyPattern.test(key)) {
              return { valid: false, error: 'invalidKey' }
            }
            return { valid: true }
          }
        }

        return {
          TSPropertySignature(node) {
            if (node.key.type === 'Literal' && typeof node.key.value === 'string') {
              const key = node.key.value
              const result = validateKey(key)
              if (!result.valid) {
                context.report({
                  node: node.key,
                  messageId: result.error,
                  data: { key }
                })
              }
            }
          },
          Property(node) {
            if (node.key.type === 'Literal' && typeof node.key.value === 'string') {
              // Keys inside a `z.*(...)` object literal are zod data-field names
              // (e.g. z.object({ 'content-type': ... })), not route/schema keys, so the
              // namespace.action convention does not apply — skip them. Anchored on the
              // zod namespace `z`, this covers z.object/z.strictObject/etc. while leaving
              // Object.freeze(...) registries (pathRegistry.ts) still validated.
              const enclosing = node.parent
              if (
                enclosing?.parent?.type === 'CallExpression' &&
                enclosing.parent.callee?.type === 'MemberExpression' &&
                enclosing.parent.callee.object?.type === 'Identifier' &&
                enclosing.parent.callee.object.name === 'z'
              ) {
                return
              }
              const key = node.key.value
              const result = validateKey(key)
              if (!result.valid) {
                context.report({
                  node: node.key,
                  messageId: result.error,
                  data: { key }
                })
              }
            }
          }
        }
      }
    }
  }
}
