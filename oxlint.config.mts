import { defineConfig } from 'oxlint'

import {
  mainImportPatterns,
  MAIN_UTILITY_CHILD_FILES,
  overrides as repositoryOverrides,
  rendererImportPatterns,
  structuredCloneGlobal,
  structuredCloneProperties,
  utilityImportPatterns,
  workspaceImportPatterns
} from './scripts/lint/repository-rules.mjs'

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
    './scripts/lint/copy.mjs',
    './scripts/lint/scroll-area.mjs',
    './scripts/lint/ui-composition.mjs',
    './scripts/lint/import-layout.mjs',
    './scripts/lint/native-platform.mjs',
    './scripts/lint/incremental-projection.mjs',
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
    ...repositoryOverrides,
    {
      files: ['resources/devtools/**/*.js'],
      globals: {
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
      files: ['src/main/core/application/**/*.{test,spec}.ts', 'src/main/services/file/**/*.{test,spec}.ts'],
      rules: {
        'native-platform/no-posix-path-mock': 'error'
      }
    },
    {
      files: ['src/renderer/**/*.{ts,tsx}'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...rendererImportPatterns,
              {
                regex: '(?:^|/)agentSessionContextCheckpoint(?:\\.[cm]?[jt]s)?$',
                message: 'Renderer code must not import internal harness checkpoint schemas.'
              }
            ]
          }
        ]
      },
      excludeFiles: ['src/renderer/**/*.test.*', 'src/renderer/**/__tests__/**', 'src/renderer/**/__mocks__/**']
    },
    {
      files: [
        'src/renderer/**/*.test.{ts,tsx}',
        'src/renderer/**/__tests__/**/*.{ts,tsx}',
        'src/renderer/**/__mocks__/**/*.{ts,tsx}'
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...workspaceImportPatterns,
              {
                regex: '(?:^|/)agentSessionContextCheckpoint(?:\\.[cm]?[jt]s)?$',
                message: 'Renderer code must not import internal harness checkpoint schemas.'
              }
            ]
          }
        ]
      }
    },
    {
      files: ['src/renderer/pages/code/**/*.{ts,tsx}'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...rendererImportPatterns,
              {
                regex:
                  '^@cherrystudio/agent-runtime-[^/]+(?:$|/(?:launcher|app-server-client|installer|terminal|v1|v2)(?:/|$))',
                message: "Use the package's browser-safe /cli declarations."
              },
              {
                regex: '(?:^|/)agentSessionContextCheckpoint(?:\\.[cm]?[jt]s)?$',
                message: 'Renderer code must not import internal harness checkpoint schemas.'
              }
            ]
          }
        ]
      },
      excludeFiles: ['src/renderer/**/*.test.*', 'src/renderer/**/__tests__/**', 'src/renderer/**/__mocks__/**']
    },
    {
      files: [
        'src/renderer/pages/code/**/*.test.{ts,tsx}',
        'src/renderer/pages/code/**/__tests__/**/*.{ts,tsx}',
        'src/renderer/pages/code/**/__mocks__/**/*.{ts,tsx}',
        'src/shared/ai/localAgent.ts'
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...workspaceImportPatterns,
              {
                regex:
                  '^@cherrystudio/agent-runtime-[^/]+(?:$|/(?:launcher|app-server-client|installer|terminal|v1|v2)(?:/|$))',
                message: "Use the package's browser-safe /cli declarations."
              },
              {
                regex: '(?:^|/)agentSessionContextCheckpoint(?:\\.[cm]?[jt]s)?$',
                message: 'Renderer code must not import internal harness checkpoint schemas.'
              }
            ]
          }
        ]
      }
    },
    {
      files: [
        'src/main/services/codeCli/{LocalAgentInstallService,installRecipe,installPolicy,installBinary,uninstall}.ts'
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...mainImportPatterns,
              {
                regex:
                  '^@agentclientprotocol/sdk(?:/|$)|(?:^|/)runtime/(?:acp|claudeCode|codex|cursor)/|(?:^|/)cli/cliProgram$',
                message: 'Installers use package component declarations and installed CLI discovery.'
              },
              {
                regex: '^@cherrystudio/agent-runtime-[^/]+(?:$|/(?:launcher|app-server-client|terminal|v1|v2)(?:/|$))',
                message: "Use the package's /cli or /installer entry for installation.",
                allowTypeImports: true
              }
            ]
          }
        ]
      }
    },
    {
      files: ['src/main/**/*.{js,mjs,cjs,ts,tsx,mts,cts}'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...mainImportPatterns,
              {
                group: ['@agentclientprotocol/sdk', '@agentclientprotocol/sdk/**'],
                message: 'Use @cherrystudio/agent-runtime-acp/v1 for desktop ACP sessions and host callbacks.'
              },
              {
                regex: '(?:^|/)verifiedStorageUnlink(?:\\.[cm]?[jt]s)?$',
                message:
                  'Physical storage unlink requires a VerifiedStorageReclaim proof inside orphan sweep or driver autoGC.'
              }
            ]
          }
        ]
      },
      excludeFiles: MAIN_UTILITY_CHILD_FILES
    },
    {
      files: MAIN_UTILITY_CHILD_FILES,
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...utilityImportPatterns,
              {
                group: ['@agentclientprotocol/sdk', '@agentclientprotocol/sdk/**'],
                message: 'Use @cherrystudio/agent-runtime-acp/v1 for desktop ACP sessions and host callbacks.'
              },
              {
                regex: '(?:^|/)verifiedStorageUnlink(?:\\.[cm]?[jt]s)?$',
                message:
                  'Physical storage unlink requires a VerifiedStorageReclaim proof inside orphan sweep or driver autoGC.'
              }
            ]
          }
        ]
      }
    },
    {
      files: [
        'src/main/ai/agents/agentOrphanSweep.ts',
        'src/main/ai/runtime/piDurable/PiDurableRuntimeDriver.ts',
        'src/main/ai/runtime/registerDrivers.ts',
        'src/main/**/__tests__/*.test.ts',
        'src/main/**/*.test.ts'
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...mainImportPatterns,
              {
                group: ['@agentclientprotocol/sdk', '@agentclientprotocol/sdk/**'],
                message: 'Use @cherrystudio/agent-runtime-acp/v1 for desktop ACP sessions and host callbacks.'
              }
            ]
          }
        ]
      }
    },
    {
      files: ['src/main/data/services/AgentSessionService.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...mainImportPatterns,
              {
                group: ['@agentclientprotocol/sdk', '@agentclientprotocol/sdk/**'],
                message: 'Use @cherrystudio/agent-runtime-acp/v1 for desktop ACP sessions and host callbacks.'
              },
              {
                regex: '(?:^|/)verifiedStorageUnlink(?:\\.[cm]?[jt]s)?$',
                message:
                  'Physical storage unlink requires a VerifiedStorageReclaim proof inside orphan sweep or driver autoGC.'
              },
              {
                regex: '(?:^|/)agentSessionContextCheckpoint(?:\\.[cm]?[jt]s)?$',
                message: 'AgentSessionService must not query harness checkpoint internals directly.'
              }
            ]
          }
        ]
      }
    },
    {
      files: ['src/main/data/services/AgentSessionMessageService.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...mainImportPatterns,
              {
                group: ['@agentclientprotocol/sdk', '@agentclientprotocol/sdk/**'],
                message: 'Use @cherrystudio/agent-runtime-acp/v1 for desktop ACP sessions and host callbacks.'
              },
              {
                regex: '(?:^|/)verifiedStorageUnlink(?:\\.[cm]?[jt]s)?$',
                message:
                  'Physical storage unlink requires a VerifiedStorageReclaim proof inside orphan sweep or driver autoGC.'
              },
              {
                regex: '^@main/ai/runtime(?:/|$)',
                message: 'AgentSessionMessageService stays decoupled from runtime drivers.'
              }
            ]
          }
        ]
      }
    },
    {
      files: ['src/main/ai/runtime/{claudeCode,codex,cursor}/**/*.{ts,tsx}'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...mainImportPatterns,
              {
                group: ['@agentclientprotocol/sdk', '@agentclientprotocol/sdk/**'],
                message: 'Use the runtime package for protocol operations.'
              },
              {
                group: [
                  '@main/ai/runtime/acp/**',
                  '../acp/**',
                  '../../acp/**',
                  '@cherrystudio/agent-runtime-acp',
                  '@cherrystudio/agent-runtime-acp/**'
                ],
                message: "Use the runtime's own driver and shared desktop host operations."
              }
            ]
          }
        ]
      }
    },
    {
      files: [
        'src/main/ai/agentSession/childTimelines.ts',
        'src/main/ai/agentSession/childArchive.ts',
        'src/main/ai/agentSession/fork/readHistoryActions.ts',
        'src/main/data/api/handlers/agentSessionMessages.ts',
        'src/main/ai/messages/ProjectionSubscriptions.ts'
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...mainImportPatterns,
              {
                regex:
                  '(^|/)(application|@application|AgentSessionRuntimeService|durableNativeContext|recoverDurableReplies|PiDurableRuntimeDriver|DurableBackend|pi-durable)(/|$)|/runtime/(pi|claudeCode|piDurable)/',
                message:
                  'Archive reads and subscriptions only access product history, checkpoints and projection sources.'
              },
              {
                regex: '.*',
                importNames: ['application', 'runtimeDriverRegistry', 'createPiDurableRuntime', 'openDurableStorage'],
                message: 'History readers receive only the read capability.'
              }
            ]
          }
        ]
      }
    },
    {
      files: [
        'packages/agent-runtime/src/textPartUpdates.ts',
        'packages/agent-runtime-pi-durable/src/previewTextAppends.ts',
        'packages/agent-runtime-pi-durable/src/toolOutputOps.ts'
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...workspaceImportPatterns,
              {
                regex:
                  '(^|/)(pi-durable|content|projection|runtime|observation|messageObservation|ThreadMessageProjection|RootMessageProjection|ChildThreadProjection)([/.]|$)',
                message:
                  'Preview decoding takes native operations only. Use the projection owner for snapshots and reconciliation.'
              },
              {
                regex: '.*',
                importNames: [
                  'ThreadFeed',
                  'ThreadSnapshot',
                  'RuntimeMessage',
                  'CherryUIMessage',
                  'MessageProjection',
                  'messageObservation',
                  'applyMessageParts'
                ],
                message: 'A part operation takes one target. Reconcile a source in its owner.'
              }
            ]
          }
        ]
      }
    },
    {
      files: ['packages/agent-runtime/src/stagePartUpdate.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...workspaceImportPatterns,
              {
                group: ['**', '!ai', '!./contracts', '!./acceptedToolPart', '!./immutable', '!./textPartUpdates']
              }
            ],
            paths: [
              {
                name: 'ai',
                allowImportNames: ['isToolUIPart']
              },
              {
                name: './contracts',
                allowImportNames: ['LivePartInput', 'RuntimePart', 'RuntimePartEdit']
              },
              {
                name: './acceptedToolPart',
                allowImportNames: ['snapshotToolPart']
              },
              {
                name: './immutable',
                allowImportNames: ['immutable']
              },
              {
                name: './textPartUpdates',
                allowImportNames: ['partEdits']
              }
            ]
          }
        ]
      }
    },
    {
      files: ['packages/agent-runtime/src/observation.ts'],
      rules: {
        'incremental-projection/addressed-writes': ['error', ['publishPart']]
      }
    },
    {
      files: ['packages/agent-runtime-claude-code/src/observation.ts'],
      rules: {
        'incremental-projection/addressed-writes': ['error', ['publish']]
      }
    },
    {
      files: ['src/main/ai/agentSession/ThreadMessageProjection.ts'],
      rules: {
        'incremental-projection/addressed-writes': ['error', ['stageParts']]
      }
    },
    {
      files: ['src/main/ai/streamManager/TopicMessageProjection.ts'],
      rules: {
        'incremental-projection/addressed-writes': ['error', ['relayAgentPart']]
      }
    },
    {
      files: ['packages/agent-runtime-claude-code/src/projection.ts'],
      rules: {
        'incremental-projection/addressed-writes': ['error', ['partial', 'applyResult', 'deny', 'spawnCall']]
      }
    },
    {
      files: ['packages/agent-runtime-pi-durable/src/projection.ts'],
      rules: {
        'incremental-projection/addressed-writes': [
          'error',
          ['appendPreview', 'updatePreviewParts', 'previewTools', 'commitToolResult']
        ]
      }
    },
    {
      files: ['src/main/ai/agentSession/RootMessageProjection.ts'],
      rules: {
        'incremental-projection/addressed-writes': ['error', ['changePart']]
      }
    },
    {
      files: ['src/main/ai/agentSession/ChildThreadProjection.ts'],
      rules: {
        'incremental-projection/addressed-writes': ['error', ['applyParts']]
      }
    },
    {
      files: ['src/main/ai/messages/MessageProjection.ts'],
      rules: {
        'incremental-projection/addressed-writes': ['error', ['queuePart', 'publishParts']]
      }
    },
    {
      files: ['packages/agent-runtime/src/textPartUpdates.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...workspaceImportPatterns,
              {
                group: ['**', '!./contracts']
              }
            ],
            paths: [
              {
                name: './contracts',
                allowImportNames: [
                  'LivePartInput',
                  'MessageObservation',
                  'NativePartUpdate',
                  'RuntimePartEdit',
                  'ObservationPayload',
                  'ProjectionEvents'
                ]
              }
            ]
          }
        ],
        'no-restricted-properties': [
          'error',
          {
            property: 'snapshot'
          },
          {
            property: 'readMessage'
          },
          {
            property: 'materialize'
          },
          {
            property: 'message'
          }
        ]
      }
    },
    {
      files: ['src/renderer/hooks/useHistoryReplies.ts', 'src/renderer/hooks/useHistoryRowUpdates.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...rendererImportPatterns,
              {
                regex:
                  '(^|/)(swr|DataApiService|useDataApi|useTopicMessages|useAgentSessionParts|useConversationHistoryQuery)(/|$)',
                message: 'Terminal handoff reads one committed reply through ReplyHistory.'
              }
            ]
          }
        ],
        'no-restricted-properties': [
          'error',
          {
            property: 'refresh'
          },
          {
            property: 'mutate'
          }
        ]
      }
    },
    {
      files: ['src/renderer/services/aiTransport/MessageProjectionService.ts'],
      rules: {
        'incremental-projection/addressed-writes': ['error', ['commitParts']]
      }
    },
    {
      files: ['src/renderer/components/chat/messages/blocks/MessagePartsRenderer.tsx'],
      rules: {
        'incremental-projection/addressed-writes': [
          'error',
          ['useAddressedMessageParts', 'AddressedProcessHistory', 'AddressedHistoryRun', 'ToolPartView']
        ]
      }
    },
    {
      files: ['src/renderer/services/aiTransport/applyLiveParts.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...rendererImportPatterns,
              {
                group: [
                  '**',
                  '!@renderer/types/message',
                  '!@shared/ai/messageProjection',
                  '!@shared/data/types/message'
                ]
              }
            ],
            paths: [
              {
                name: '@renderer/types/message',
                allowImportNames: ['MessageTextChange']
              },
              {
                name: '@shared/ai/messageProjection',
                allowImportNames: ['LivePartPatch', 'PartPlacement', 'updatedPartValue']
              },
              {
                name: '@shared/data/types/message',
                allowImportNames: ['CherryMessagePart']
              }
            ]
          }
        ],
        'no-restricted-properties': [
          'error',
          {
            property: 'snapshot'
          },
          {
            property: 'readMessage'
          },
          {
            property: 'materialize'
          }
        ]
      }
    },
    {
      files: ['src/renderer/hooks/agent/useProjectionPart.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...rendererImportPatterns,
              {
                group: ['**', '!react', '!@renderer/types/message', '!@shared/data/types/message']
              }
            ],
            paths: [
              {
                name: '@renderer/types/message',
                allowImportNames: ['ProjectionPartReader']
              },
              {
                name: 'react',
                allowImportNames: ['createContext', 'useCallback', 'use', 'useSyncExternalStore']
              },
              {
                name: '@shared/data/types/message',
                allowImportNames: ['CherryMessagePart']
              }
            ]
          }
        ],
        'no-restricted-properties': [
          'error',
          {
            property: 'snapshot'
          },
          {
            property: 'readMessage'
          },
          {
            property: 'materialize'
          }
        ]
      }
    },
    {
      files: [
        'src/renderer/pages/agents/useAgentChatRuntimeState.ts',
        'src/renderer/services/voice/AutoReadService.ts'
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              ...rendererImportPatterns,
              {
                regex: '(^|/)MessageProjectionService(\\.[cm]?[jt]s)?$',
                message: 'Subscribe to execution snapshots and text appends through the overlay.'
              },
              {
                regex: '.*',
                importNames: ['MessageProjectionService', 'messageProjectionService'],
                message: 'Subscribe to execution snapshots and text appends through the overlay.'
              }
            ]
          }
        ]
      }
    },
    {
      files: ['**/*.test.*', '**/*.spec.*', '**/__tests__/**'],
      rules: {
        'import/first': 'off'
      }
    },
    {
      files: [
        '**/*.test.*',
        '**/*.spec.*',
        '**/__tests__/**',
        '**/tests/**',
        'packages/provider-registry/compat/*-validator.mjs'
      ],
      rules: {
        'copy/no-json-roundtrip': 'off'
      }
    },
    {
      files: ['src/renderer/**/*.{ts,tsx}', 'packages/ui/src/**/*.{ts,tsx}', 'packages/file-preview/src/**/*.{ts,tsx}'],
      rules: {
        'cherry-scroll-area/no-container-padding': 'error',
        'cherry-ui/dropdown-consistent-inset': 'error',
        'cherry-ui/no-dark-variant-shadowing': 'error',
        'cherry-ui/no-header-in-setting-group': 'error',
        'cherry-ui/no-popover-menu': 'error',
        'shadcn/no-restyle': [
          'error',
          {
            allow: ['*'],
            componentImports: ['^@renderer/components/SettingsPrimitives$'],
            contracts: [
              {
                pattern: '^(?:DropdownMenu|ContextMenu)(?:Content|SubContent)$',
                deny: ['rounded-*', 'shadow-*', 'border-*', 'bg-*', 'p-*', 'px-*', 'py-*'],
                message:
                  'Menu surface radius, shadow, border, background, and padding are owned by @cherrystudio/ui. Keep consumer classes limited to layout sizing (e.g. w-*, min-w-*, max-h-*).'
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
    'copy/no-json-roundtrip': 'error',
    'import/first': 'error',
    'import-layout/no-block-comments-between-imports': 'error',
    'native-platform/explicit-tags': 'error',
    'no-array-constructor': 'off',
    'no-caller': 'error',
    'no-eval': 'error',
    'no-fallthrough': 'error',
    'no-restricted-globals': ['error', structuredCloneGlobal],
    'no-restricted-properties': ['error', ...structuredCloneProperties],
    'no-unassigned-vars': 'error',
    'no-unused-expressions': 'off',
    'no-unused-vars': [
      'error',
      {
        caughtErrors: 'none'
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
    'typescript/no-base-to-string': 'off', // TODO: warn
    'typescript/no-duplicate-enum-values': 'error',
    'typescript/no-duplicate-type-constituents': 'error',
    'typescript/no-empty-object-type': 'off',
    'typescript/no-explicit-any': 'off',
    'typescript/no-extra-non-null-assertion': 'error',
    'typescript/no-floating-promises': 'error',
    'typescript/no-for-in-array': 'error',
    'typescript/no-implied-eval': 'off', // TODO: warn
    'typescript/no-meaningless-void-operator': 'error',
    'typescript/no-misused-new': 'error',
    'typescript/no-misused-spread': 'off', // TODO: warn
    'typescript/no-namespace': 'error',
    'typescript/no-non-null-asserted-optional-chain': 'off',
    'typescript/no-redundant-type-constituents': 'off', // TODO: warn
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
    'typescript/require-array-sort-compare': 'off', // TODO: warn
    'typescript/restrict-template-expressions': 'off', // TODO: warn
    'typescript/triple-slash-reference': 'error',
    'typescript/unbound-method': 'off', // TODO: warn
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
