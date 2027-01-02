import { defineConfig } from 'oxlint'

import { overrides as agentDiffOverrides } from './scripts/lint/agent-diff.mjs'
import { overrides as barrelOverrides } from './scripts/lint/barrel.mjs'
import { overrides as chatRowLayoutOverrides } from './scripts/lint/chat-row-layout.mjs'
import { overrides as composerBoundaryOverrides } from './scripts/lint/composer-boundaries.mjs'
import { overrides as copyOverrides, ruleSettings as copyRules } from './scripts/lint/copy.mjs'
import { overrides as dataSchemaKeyOverrides } from './scripts/lint/data-schema-key.mjs'
import { overrides as derivedStateOverrides } from './scripts/lint/derived-state.mjs'
import { overrides as filepathBrandOverrides } from './scripts/lint/filepath-brand.mjs'
import { overrides as highlightBoundaryOverrides } from './scripts/lint/highlight-boundary.mjs'
import { overrides as i18nOverrides } from './scripts/lint/i18n.mjs'
import { overrides as importBoundaryOverrides } from './scripts/lint/import-boundaries.mjs'
import { overrides as importLayoutOverrides, ruleSettings as importLayoutRules } from './scripts/lint/import-layout.mjs'
import { overrides as incrementalProjectionOverrides } from './scripts/lint/incremental-projection.mjs'
import { overrides as lifecycleOverrides } from './scripts/lint/lifecycle.mjs'
import { overrides as mcpContractBoundaryOverrides } from './scripts/lint/mcp-contract-boundary.mjs'
import { overrides as mcpWarmBoundaryOverrides } from './scripts/lint/mcp-warm-boundary.mjs'
import { overrides as namingOverrides } from './scripts/lint/naming.mjs'
import {
  overrides as nativePlatformOverrides,
  ruleSettings as nativePlatformRules
} from './scripts/lint/native-platform.mjs'
import { overrides as pluginContractOverrides } from './scripts/lint/plugin-contract.mjs'
import { overrides as rendererPerfOverrides } from './scripts/lint/renderer-perf.mjs'
import { overrides as restrictedSyntaxOverrides } from './scripts/lint/restricted-syntax.mjs'
import { overrides as scrollAreaOverrides } from './scripts/lint/scroll-area.mjs'
import { overrides as sessionReadinessBoundaryOverrides } from './scripts/lint/session-readiness-boundary.mjs'
import { overrides as toolMediaBoundaryOverrides } from './scripts/lint/tool-media-boundary.mjs'
import { overrides as transactionBoundaryOverrides } from './scripts/lint/transaction-boundary.mjs'
import { overrides as uiCompositionOverrides } from './scripts/lint/ui-composition.mjs'

export default defineConfig({
  categories: {},
  env: {
    es2022: true,
    node: true,
    browser: true
  },
  globals: {},
  jsPlugins: [
    '@shadcn/lint',
    './scripts/lint/agent-diff.mjs',
    './scripts/lint/barrel.mjs',
    './scripts/lint/chat-row-layout.mjs',
    './scripts/lint/composer-boundaries.mjs',
    './scripts/lint/copy.mjs',
    './scripts/lint/data-schema-key.mjs',
    './scripts/lint/derived-state.mjs',
    './scripts/lint/filepath-brand.mjs',
    './scripts/lint/highlight-boundary.mjs',
    './scripts/lint/i18n.mjs',
    './scripts/lint/import-boundaries.mjs',
    './scripts/lint/import-layout.mjs',
    './scripts/lint/incremental-projection.mjs',
    './scripts/lint/lifecycle.mjs',
    './scripts/lint/mcp-contract-boundary.mjs',
    './scripts/lint/mcp-warm-boundary.mjs',
    './scripts/lint/naming.mjs',
    './scripts/lint/native-platform.mjs',
    './scripts/lint/plugin-contract.mjs',
    './scripts/lint/renderer-perf.mjs',
    './scripts/lint/restricted-syntax.mjs',
    './scripts/lint/scroll-area.mjs',
    './scripts/lint/session-readiness-boundary.mjs',
    './scripts/lint/tool-media-boundary.mjs',
    './scripts/lint/transaction-boundary.mjs',
    './scripts/lint/ui-composition.mjs',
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
    'scripts/cloudflare-worker.js',
    'src/main/services/nutstore/sso/lib/**',
    'src/renderer/ui/**',
    'packages/**/dist',
    'native/system-speech/dist',
    'scripts/data-classify/**',
    '.conductor/**',
    'src/renderer/routeTree.gen.ts',
    'packages/**/storybook-static/**'
  ],
  options: {
    typeAware: true
  },
  overrides: [
    ...restrictedSyntaxOverrides,
    ...agentDiffOverrides,
    ...barrelOverrides,
    ...chatRowLayoutOverrides,
    ...composerBoundaryOverrides,
    ...copyOverrides,
    ...dataSchemaKeyOverrides,
    ...derivedStateOverrides,
    ...filepathBrandOverrides,
    ...highlightBoundaryOverrides,
    ...i18nOverrides,
    ...importBoundaryOverrides,
    ...pluginContractOverrides,
    ...importLayoutOverrides,
    ...incrementalProjectionOverrides,
    ...lifecycleOverrides,
    ...mcpContractBoundaryOverrides,
    ...mcpWarmBoundaryOverrides,
    ...namingOverrides,
    ...nativePlatformOverrides,
    ...rendererPerfOverrides,
    ...scrollAreaOverrides,
    ...sessionReadinessBoundaryOverrides,
    ...toolMediaBoundaryOverrides,
    ...transactionBoundaryOverrides,
    ...uiCompositionOverrides,
    {
      files: ['resources/devtools/**/*.js'],
      globals: {
        buildCurlCommand: 'readonly',
        chrome: 'readonly'
      }
    },
    {
      files: ['docs/dev/references/mini-app/examples/capability-tests/app.js'],
      globals: {
        cherry: 'readonly'
      }
    },
    {
      files: ['**/*.{ts,tsx,mts,cts}'],
      rules: {
        'eslint/no-undef': 'off',
        'eslint/prefer-const': 'error'
      }
    },
    {
      files: [
        'src/renderer/**/*.{ts,tsx}',
        'packages/ui/src/**/*.{ts,tsx}',
        'packages/file-preview/src/**/*.{ts,tsx}',
        'plugins/**/*.{ts,tsx}'
      ],
      rules: {
        'shadcn/no-restyle': [
          'error',
          {
            allow: ['*'],
            componentImports: ['^@renderer/components/SettingsPrimitives$'],
            contracts: [
              {
                pattern: '^(?:DropdownMenu|ContextMenu)(?:Content|SubContent)$',
                deny: ['rounded-*', 'shadow-*', 'border', 'border-*', 'ring', 'ring-*', 'bg-*', 'p-*', 'px-*', 'py-*'],
                message:
                  'Menu surface radius, shadow, border, ring, background, and padding are owned by @cherrystudio/ui. Keep consumer classes limited to layout sizing (e.g. w-*, min-w-*, max-h-*).'
              },
              {
                pattern: '^PopoverContent$',
                deny: ['rounded-*', 'shadow-*', 'border', 'border-*', 'ring', 'ring-*', 'bg-*'],
                message:
                  'Popover surface radius, shadow, border, ring, and background are owned by @cherrystudio/ui. Keep consumer classes limited to layout/padding (e.g. w-*, max-h-*, p-*), or pass surface="bare" to render a custom surface inside.'
              },
              {
                pattern: '^Switch$',
                deny: ['bg-*', 'rounded-*', 'border-*', 'h-*', 'w-*', 'size-*'],
                message:
                  'Switch visual styling and dimensions are owned by @cherrystudio/ui. Use the `size` prop instead of restyling via className.'
              },
              {
                pattern: '^SettingsPageHeader$',
                deny: ['bg-*', 'border-*', 'rounded-*', 'shadow-*', 'p-*', 'px-*', 'py-*', 'text-*', 'font-*'],
                message:
                  'SettingsPageHeader alignment, padding, and typography are owned by SettingsPrimitives. Do not restyle via className.'
              },
              {
                pattern: '^SettingTitle$',
                deny: ['bg-*', 'border-*', 'rounded-*', 'p-*', 'px-*', 'py-*', 'text-*', 'font-*'],
                message:
                  'SettingTitle typography, color, and padding are owned by SettingsPrimitives. Keep className limited to layout alignment (e.g. justify-start, gap-*).'
              },
              {
                pattern: '^(?:Checkbox|RadioGroupItem)$',
                deny: ['m-*', 'mt-*', 'mb-*', 'my-*', 'translate-y-*', 'self-*'],
                message:
                  'Do not vertically offset Checkbox or RadioGroupItem via className (m-*, mt-*, mb-*, my-*, translate-y-*, self-*). Align inline controls with ControlRow or ControlSlot from @cherrystudio/ui.'
              },
              {
                pattern: '^ControlRow$',
                deny: ['items-*'],
                message:
                  'ControlRow owns first-line alignment via items-start and ControlSlot (h-[1lh]). Do not override align-items (e.g. items-center) via className.'
              },
              {
                pattern: '^ControlSlot$',
                deny: ['h-*', 'm-*', 'mt-*', 'mb-*', 'my-*', 'translate-y-*', 'items-*', 'self-*'],
                message:
                  'ControlSlot owns single-line (h-[1lh]) vertical centering. Do not override height, alignment, or vertical offsets via className.'
              },
              {
                pattern: '^Composer$',
                deny: ['rounded-*', 'shadow-*', 'border', 'border-*', 'ring', 'ring-*', 'bg-*', 'p-*', 'px-*', 'py-*'],
                message:
                  'Composer surface background, border, radius, ring, shadow, and padding are owned by @cherrystudio/ui. Use the `size` and `layout` props and keep consumer classes limited to outer layout positioning (e.g. w-*, max-w-*, mx-*).'
              }
            ]
          }
        ],
        'shadcn/no-raw-colors': [
          'off',
          {
            allow: ['outline-dot', 'outline-text']
          }
        ],
        'shadcn/no-unknown-classes': [
          'off',
          {
            allow: [
              'lucide-custom',
              'selectable',
              'message-content-container',
              'message-thought-container',
              'MessageFooter',
              'message',
              'message-user',
              'message-assistant',
              'in-popover',
              'selected',
              'multi-select-mode',
              'drag',
              'nodrag',
              'clear-context-divider',
              'source-view',
              'mini-app-icon-frame',
              'outline-dot',
              'outline-text'
            ]
          }
        ]
      }
    },
    {
      env: {
        node: true
      },
      files: [
        'src/main/**',
        'resources/scripts/**',
        'scripts/**',
        'playwright.config.ts',
        'electron.vite.config.ts',
        'packages/ui/scripts/**'
      ]
    },
    {
      env: {
        browser: true
      },
      files: [
        'src/renderer/**/*.{ts,tsx}',
        'packages/aiCore/**',
        'packages/extension-table-plus/**',
        'packages/file-preview/src/**',
        'packages/ui/**'
      ]
    },
    {
      env: {
        node: true,
        vitest: true
      },
      files: ['**/__tests__/*.test.{ts,tsx}', 'tests/**']
    },
    {
      // Limit the #24205 pilot to the nine repaired tests and the three reviewed Vitest rules.
      files: [
        'src/main/services/file/__tests__/FileManager.ipc-v2.test.ts',
        'src/main/data/services/__tests__/FileEntryService.test.ts',
        'src/main/data/db/seeding/seeders/__tests__/translateLanguageSeeder.test.ts',
        'src/shared/data/types/__tests__/uiParts.test.ts',
        'src/shared/data/api/schemas/__tests__/knowledges.test.ts',
        'src/renderer/utils/translate/__tests__/scrollSync.test.ts',
        'src/renderer/windows/main/onboarding/__tests__/OnboardingPage.test.tsx',
        'packages/file-preview/src/plugins/spreadsheet/__tests__/parser.parseWorkbook.test.ts',
        'packages/file-preview/src/plugins/spreadsheet/__tests__/formula.evaluator.test.ts'
      ],
      plugins: ['vitest'],
      rules: {
        'vitest/expect-expect': 'off',
        'vitest/hoisted-apis-on-top': 'off',
        'vitest/no-conditional-tests': 'off',
        'vitest/no-disabled-tests': 'off',
        'vitest/no-focused-tests': 'off',
        'vitest/no-standalone-expect': 'off',
        'vitest/prefer-snapshot-hint': 'off',
        'vitest/require-awaited-expect-poll': 'off',
        'vitest/require-local-test-context-for-concurrent-snapshots': 'off',
        'vitest/require-mock-type-parameters': 'off',
        'vitest/require-to-throw-message': 'off',
        'vitest/valid-describe-callback': 'off',
        'vitest/valid-expect-in-promise': 'off',
        'vitest/valid-title': 'off',
        'vitest/warn-todo': 'off',
        'vitest/valid-expect': 'error',
        'vitest/no-conditional-expect': 'error',
        'vitest/no-identical-title': 'error'
      }
    },
    {
      env: {
        browser: true,
        node: true
      },
      files: ['src/preload/**']
    },
    {
      files: ['packages/ai-sdk-provider/**'],
      globals: {
        fetch: 'readonly'
      }
    }
  ],
  plugins: ['unicorn', 'typescript', 'oxc', 'import', 'react'],
  rules: {
    ...copyRules,
    ...importLayoutRules,
    ...nativePlatformRules,
    'no-array-constructor': 'off',
    'no-caller': 'error',
    'no-eval': 'error',
    'no-fallthrough': 'error',
    'no-unassigned-vars': 'error',
    'no-unused-expressions': 'off',
    'no-unused-vars': [
      'error',
      {
        caughtErrors: 'none',
        ignoreRestSiblings: true,
        argsIgnorePattern: '^_'
      }
    ],
    'no-useless-rename': 'error',
    'oxc/bad-array-method-on-arguments': 'error',
    'oxc/bad-char-at-comparison': 'error',
    'oxc/bad-comparison-sequence': 'error',
    'oxc/bad-min-max-func': 'error',
    'oxc/bad-object-literal-comparison': 'error',
    'oxc/bad-replace-all-arg': 'error',
    'oxc/const-comparisons': 'error',
    'oxc/double-comparisons': 'error',
    'oxc/erasing-op': 'error',
    'oxc/missing-throw': 'error',
    'oxc/number-arg-out-of-range': 'error',
    'oxc/only-used-in-recursion': 'off',
    'oxc/uninvoked-array-callback': 'error',
    'typescript/await-thenable': 'warn',
    'typescript/consistent-type-imports': 'error',
    'typescript/no-array-constructor': 'error',
    'typescript/no-array-delete': 'error',
    'typescript/no-base-to-string': 'off',
    // TODO: warn
    'typescript/no-duplicate-enum-values': 'error',
    'typescript/no-duplicate-type-constituents': 'error',
    'typescript/no-empty-object-type': 'off',
    'typescript/no-explicit-any': 'off',
    'typescript/no-extra-non-null-assertion': 'error',
    'typescript/no-floating-promises': 'error',
    'typescript/no-for-in-array': 'error',
    'typescript/no-implied-eval': 'off',
    // TODO: warn
    'typescript/no-meaningless-void-operator': 'error',
    'typescript/no-misused-new': 'error',
    'typescript/no-misused-spread': 'off',
    // TODO: warn
    'typescript/no-namespace': 'error',
    'typescript/no-non-null-asserted-optional-chain': 'off',
    'typescript/no-redundant-type-constituents': 'off',
    // TODO: warn
    'typescript/no-require-imports': 'off',
    'typescript/no-this-alias': 'error',
    'typescript/no-unnecessary-parameter-property-assignment': 'error',
    'typescript/no-unnecessary-type-assertion': 'error',
    'typescript/no-unnecessary-type-constraint': 'error',
    'typescript/no-unsafe-declaration-merging': 'error',
    'typescript/no-unsafe-function-type': 'error',
    'typescript/no-unsafe-unary-minus': 'error',
    'typescript/no-useless-default-assignment': 'error',
    'typescript/no-useless-empty-export': 'error',
    'typescript/no-wrapper-object-types': 'error',
    'typescript/prefer-as-const': 'error',
    'typescript/prefer-namespace-keyword': 'error',
    'typescript/require-array-sort-compare': 'off',
    // TODO: warn
    'typescript/restrict-template-expressions': 'off',
    // TODO: warn
    'typescript/triple-slash-reference': 'error',
    'typescript/unbound-method': 'off',
    // TODO: warn
    'unicorn/no-await-in-promise-methods': 'error',
    'unicorn/no-empty-file': 'off',
    'unicorn/no-invalid-fetch-options': 'error',
    'unicorn/no-invalid-remove-event-listener': 'error',
    'unicorn/no-new-array': 'off',
    'unicorn/no-single-promise-in-promise-methods': 'error',
    'unicorn/no-thenable': 'off',
    'unicorn/no-unnecessary-await': 'error',
    'unicorn/no-useless-fallback-in-spread': 'error',
    'unicorn/no-useless-length-check': 'error',
    'unicorn/no-useless-spread': 'off',
    'unicorn/prefer-set-size': 'error',
    'unicorn/prefer-string-starts-ends-with': 'error',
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
    // Enable the existing Hooks rules without opting this migration into React Compiler checks.
    'react/globals': 'off',
    'react/immutability': 'off',
    'react/incompatible-library': 'off',
    'react/no-children-prop': 'off',
    'react/preserve-manual-memoization': 'off',
    'react/purity': 'off',
    'react/refs': 'off',
    'react/set-state-in-effect': 'off',
    'react/static-components': 'off',
    'react/use-memo': 'off',
    'unused-imports/no-unused-imports': 'error',
    'import-zod/prefer-zod-namespace': 'error'
  },
  settings: {
    shadcn: {
      ui: '@cherrystudio/ui',
      themeImports: ['^@cherrystudio/ui/styles/'],
      note: 'See DESIGN.md and packages/ui/docs/design-token-system.md.'
    },
    jsdoc: {
      augmentsExtendsReplacesDocs: false,
      exemptDestructuredRootsFromChecks: false,
      ignoreInternal: false,
      ignorePrivate: false,
      ignoreReplacesDocs: true,
      implementsReplacesDocs: false,
      overrideReplacesDocs: true,
      tagNamePreference: {}
    },
    'jsx-a11y': {
      attributes: {},
      components: {}
    },
    next: {
      rootDir: []
    },
    react: {
      formComponents: [],
      linkComponents: []
    }
  }
})
