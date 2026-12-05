import { defineConfig } from 'oxlint'

import { overrides } from './scripts/lint/repository-rules.mjs'

export default defineConfig({
  env: { es2022: true, node: true, browser: true },
  categories: { correctness: 'off' },
  plugins: ['import', 'react', 'typescript'],
  jsPlugins: [
    {
      name: 'repository',
      specifier: './scripts/lint/repository-rules.mjs'
    },
    {
      name: '@eslint-react',
      specifier: './scripts/lint/react-rules.mjs'
    },
    {
      name: 'unused-imports',
      specifier: 'eslint-plugin-unused-imports'
    },
    {
      name: 'import-zod',
      specifier: 'eslint-plugin-import-zod'
    }
  ],
  ignorePatterns: [
    'node_modules/**',
    'build/**',
    'dist/**',
    'out/**',
    'local/**',
    'tests/**',
    '.yarn/**',
    '.gitignore',
    '.conductor/**',
    'scripts/cloudflare-worker.js',
    'src/main/services/nutstore/sso/lib/**',
    'src/renderer/ui/**',
    'src/renderer/routeTree.gen.ts',
    'packages/**/dist',
    'native/system-speech/dist',
    'packages/**/storybook-static/**',
    'scripts/data-classify/**'
  ],
  rules: {
    'eslint/getter-return': 'error',
    'eslint/no-misleading-character-class': 'error',
    'eslint/no-undef': 'error',
    'eslint/no-unreachable': 'error',
    '@eslint-react/jsx-key-before-spread': 'warn',
    '@eslint-react/no-access-state-in-setstate': 'error',
    '@eslint-react/no-children-count': 'warn',
    '@eslint-react/no-children-for-each': 'warn',
    '@eslint-react/no-children-map': 'warn',
    '@eslint-react/no-children-only': 'warn',
    '@eslint-react/no-clone-element': 'warn',
    '@eslint-react/no-comment-textnodes': 'warn',
    '@eslint-react/no-component-will-mount': 'error',
    '@eslint-react/no-component-will-receive-props': 'error',
    '@eslint-react/no-component-will-update': 'error',
    '@eslint-react/no-context-provider': 'warn',
    '@eslint-react/no-create-ref': 'error',
    '@eslint-react/no-default-props': 'error',
    '@eslint-react/no-direct-mutation-state': 'error',
    '@eslint-react/no-duplicate-key': 'warn',
    '@eslint-react/no-forward-ref': 'warn',
    '@eslint-react/no-implicit-key': 'warn',
    '@eslint-react/no-missing-key': 'error',
    '@eslint-react/no-misused-capture-owner-stack': 'error',
    '@eslint-react/no-nested-lazy-component-declarations': 'warn',
    '@eslint-react/no-prop-types': 'error',
    '@eslint-react/no-redundant-should-component-update': 'error',
    '@eslint-react/no-set-state-in-component-did-mount': 'warn',
    '@eslint-react/no-set-state-in-component-did-update': 'warn',
    '@eslint-react/no-set-state-in-component-will-update': 'warn',
    '@eslint-react/no-string-refs': 'error',
    '@eslint-react/no-unsafe-component-will-mount': 'warn',
    '@eslint-react/no-unsafe-component-will-receive-props': 'warn',
    '@eslint-react/no-unsafe-component-will-update': 'warn',
    '@eslint-react/no-unused-class-component-members': 'warn',
    '@eslint-react/no-unused-state': 'warn',
    '@eslint-react/no-use-context': 'warn',
    '@eslint-react/no-useless-forward-ref': 'warn',
    '@eslint-react/dom-no-dangerously-set-innerhtml-with-children': 'error',
    '@eslint-react/dom-no-find-dom-node': 'error',
    '@eslint-react/dom-no-flush-sync': 'error',
    '@eslint-react/dom-no-hydrate': 'error',
    '@eslint-react/dom-no-missing-button-type': 'warn',
    '@eslint-react/dom-no-missing-iframe-sandbox': 'warn',
    '@eslint-react/dom-no-namespace': 'error',
    '@eslint-react/dom-no-render': 'error',
    '@eslint-react/dom-no-render-return-value': 'error',
    '@eslint-react/dom-no-script-url': 'warn',
    '@eslint-react/dom-no-unsafe-iframe-sandbox': 'warn',
    '@eslint-react/dom-no-unsafe-target-blank': 'warn',
    '@eslint-react/dom-no-use-form-state': 'error',
    '@eslint-react/dom-no-void-elements-with-children': 'error',
    '@eslint-react/web-api-no-leaked-interval': 'warn',
    '@eslint-react/web-api-no-leaked-resize-observer': 'warn',
    '@eslint-react/naming-convention-context-name': 'warn',
    'react/rules-of-hooks': 'error',
    'react/exhaustive-deps': 'warn',
    'unused-imports/no-unused-imports': 'error',
    'import-zod/prefer-zod-namespace': 'error'
  },
  overrides: [
    { files: ['resources/devtools/**/*.js'], globals: { chrome: 'readonly' } },
    { files: ['docs/dev/references/mini-app/examples/capability-tests/app.js'], globals: { cherry: 'readonly' } },
    {
      files: ['**/*.{ts,tsx,mts,cts}'],
      rules: {
        'eslint/no-undef': 'off',
        'eslint/prefer-const': 'error'
      }
    },
    ...overrides
  ]
})
