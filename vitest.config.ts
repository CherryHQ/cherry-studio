import { resolve } from 'path'

import { defineConfig } from 'vitest/config'

import electronViteConfig from './electron.vite.config'

// The repository intentionally remains CommonJS while Vite bundles its TypeScript
// config files. Native config loading cannot parse that combination yet.
process.env.VITE_CONFIG_NATIVE_IGNORE_WARNING = 'true'

// Pin the test timezone to UTC so date-dependent tests are deterministic on every
// machine. CI runners default to UTC; without this, tests that bucket UTC timestamps
// by local day (e.g. Topics "Today/Yesterday") pass in CI but fail on dev machines in
// a non-UTC zone. Set here (main process, before workers spawn) so every thread worker
// inherits TZ=UTC at creation and V8 parses Date in UTC from the start.
process.env.TZ = 'UTC'

// Fork workers pipe their output into the runner streams. The full suite can
// legitimately attach more listeners than Node's default warning threshold.
process.stdout.setMaxListeners(64)
process.stderr.setMaxListeners(64)

const mainConfig = (electronViteConfig as any).main
const rendererConfig = (electronViteConfig as any).renderer
// Cap workers so subprocess, worker-thread and timing tests have CPU headroom.
const maxWorkers = process.env.CI ? '50%' : 2

export default defineConfig({
  test: {
    tags: [{ name: 'native/windows' }, { name: 'native/macos' }],
    projects: [
      // 主进程单元测试配置
      {
        extends: true,
        plugins: mainConfig.plugins,
        define: { __CLAUDE_CODE_BINARY_MANIFEST__: mainConfig.define.__CLAUDE_CODE_BINARY_MANIFEST__ },
        resolve: {
          alias: [...mainConfig.resolve.alias, { find: '@renderer', replacement: resolve('src/renderer') }]
        },
        test: {
          name: 'main',
          environment: 'node',
          // pool: 'forks' — better-sqlite3 is a NAN/V8 native addon that is not safe under
          // worker_threads (its finalizers crash at thread teardown — SIGSEGV at process exit).
          // Forks give each worker a clean V8 isolate. (This mirrors Vitest 3's own default pool,
          // which is `forks` for native-addon safety; the global config below overrides it back
          // to the faster `threads` for the non-native projects.)
          pool: 'forks',
          setupFiles: ['tests/main.setup.ts'],
          include: [
            'src/main/**/*.{test,spec}.{ts,tsx}',
            'src/main/**/__tests__/**/*.{test,spec}.{ts,tsx}',
            'tests/helpers/**/__tests__/**/*.{test,spec}.{ts,tsx}'
          ],
          exclude: ['tests/helpers/renderer/**'],
          benchmark: {
            include: ['src/main/**/*.bench.{ts,tsx}', 'src/main/**/__tests__/**/*.bench.{ts,tsx}']
          }
        }
      },
      // 渲染进程单元测试配置
      {
        extends: true,
        plugins: rendererConfig.plugins.filter((plugin: any) => plugin.name !== 'tailwindcss'),
        resolve: {
          alias: rendererConfig.resolve.alias
        },
        test: {
          name: 'renderer',
          environment: 'jsdom',
          setupFiles: ['@vitest/web-worker', 'tests/renderer.setup.ts'],
          include: [
            'src/renderer/**/*.{test,spec}.{ts,tsx}',
            'src/renderer/**/__tests__/**/*.{test,spec}.{ts,tsx}',
            'tests/helpers/renderer/**/__tests__/**/*.{test,spec}.{ts,tsx}'
          ],
          benchmark: {
            include: ['src/renderer/**/*.bench.{ts,tsx}', 'src/renderer/**/__tests__/**/*.bench.{ts,tsx}']
          }
        }
      },
      {
        extends: true,
        resolve: {
          alias: [
            { find: /^@cherrystudio\/ui$/, replacement: resolve('packages/file-preview/src/bundledUi.ts') },
            { find: '@cherrystudio/ui', replacement: resolve('packages/ui/src') }
          ]
        },
        test: {
          name: 'file-preview',
          environment: 'jsdom',
          setupFiles: ['@vitest/web-worker', 'tests/file-preview.setup.ts'],
          include: ['packages/file-preview/src/**/*.test.{ts,tsx}']
        }
      },
      // 脚本单元测试配置
      {
        extends: true,
        resolve: {
          alias: {
            '@cherrystudio/plugin-sdk/gen-ui': resolve(__dirname, 'packages/plugin-sdk/src/server/genUi.ts'),
            '@cherrystudio/plugin-sdk/server/agent': resolve(
              __dirname,
              'packages/plugin-sdk/src/server/agent/index.ts'
            ),
            '@cherrystudio/plugin-sdk/server': resolve(__dirname, 'packages/plugin-sdk/src/server/index.ts'),
            ...rendererConfig.resolve.alias
          }
        },
        test: {
          name: 'scripts',
          environment: 'node',
          include: ['scripts/**/*.{test,spec}.{ts,tsx}', 'scripts/**/__tests__/**/*.{test,spec}.{ts,tsx}'],
          benchmark: {
            include: ['scripts/**/*.bench.{ts,tsx}', 'scripts/**/__tests__/**/*.bench.{ts,tsx}']
          }
        }
      },
      // aiCore 包单元测试配置
      {
        extends: 'packages/aiCore/vitest.config.ts',
        test: {
          name: 'aiCore',
          environment: 'node',
          // Extending the package config bypasses root config inheritance.
          maxWorkers,
          include: [
            'packages/aiCore/**/*.{test,spec}.{ts,tsx}',
            'packages/aiCore/**/__tests__/**/*.{test,spec}.{ts,tsx}'
          ],
          benchmark: {
            include: ['packages/aiCore/**/*.bench.{ts,tsx}', 'packages/aiCore/**/__tests__/**/*.bench.{ts,tsx}']
          }
        }
      },
      // shared 包单元测试配置
      {
        extends: true,
        resolve: {
          alias: {
            '@shared': resolve('src/shared'),
            '@cherrystudio/ai-core/contextOverflow': resolve('packages/aiCore/src/contextOverflow.ts'),
            '@cherrystudio/model-runtime/host': resolve('packages/model-runtime/src/host.ts'),
            '@cherrystudio/model-runtime/errors': resolve('packages/model-runtime/src/errors.ts'),
            '@cherrystudio/model-runtime/usage': resolve('packages/model-runtime/src/usage.ts'),
            '@cherrystudio/model-runtime/tools': resolve('packages/model-runtime/src/tools.ts'),
            '@cherrystudio/model-runtime/wire': resolve('packages/model-runtime/src/wire.ts'),
            '@cherrystudio/model-runtime/middlewares': resolve('packages/model-runtime/src/middlewares.ts'),
            '@cherrystudio/model-runtime/providers': resolve('packages/model-runtime/src/providers.ts'),
            '@cherrystudio/model-runtime/providers-cloud': resolve('packages/model-runtime/src/providers-cloud.ts'),
            '@cherrystudio/model-runtime/types': resolve('packages/model-runtime/src/types.ts'),
            '@cherrystudio/model-runtime/route': resolve('packages/model-runtime/src/route.ts'),
            '@cherrystudio/model-runtime/routing': resolve('packages/model-runtime/src/routing.ts'),
            '@cherrystudio/model-runtime/retry': resolve('packages/model-runtime/src/retry.ts'),
            '@cherrystudio/model-runtime/runtime': resolve('packages/model-runtime/src/runtime.ts'),
            '@cherrystudio/model-runtime': resolve('packages/model-runtime/src/index.ts'),
            '@cherrystudio/provider-registry/data': resolve('packages/provider-registry/src/bundled-catalog'),
            '@cherrystudio/provider-registry/node': resolve('packages/provider-registry/src/registry-loader'),
            '@cherrystudio/provider-registry': resolve('packages/provider-registry/src'),
            '@cherrystudio/web-search/catalog': resolve('packages/web-search/src/catalog.ts'),
            '@cherrystudio/web-search': resolve('packages/web-search/src/index.ts'),
            '@cherrystudio/cherry-avatar': resolve('packages/cherry-avatar/src/index.ts')
          }
        },
        test: {
          name: 'shared',
          environment: 'node',
          include: ['src/shared/**/*.{test,spec}.{ts,tsx}', 'src/shared/**/__tests__/**/*.{test,spec}.{ts,tsx}'],
          benchmark: {
            include: ['src/shared/**/*.bench.{ts,tsx}', 'src/shared/**/__tests__/**/*.bench.{ts,tsx}']
          }
        }
      },
      // preload 单元测试配置
      {
        extends: true,
        resolve: {
          alias: {
            '@shared': resolve('src/shared'),
            '@cherrystudio/ai-core/contextOverflow': resolve('packages/aiCore/src/contextOverflow.ts'),
            '@cherrystudio/model-runtime/errors': resolve('packages/model-runtime/src/errors.ts'),
            '@cherrystudio/model-runtime/types': resolve('packages/model-runtime/src/types.ts'),
            '@cherrystudio/model-runtime/route': resolve('packages/model-runtime/src/route.ts'),
            '@cherrystudio/model-runtime/routing': resolve('packages/model-runtime/src/routing.ts'),
            '@cherrystudio/model-runtime/wire': resolve('packages/model-runtime/src/wire.ts'),
            '@cherrystudio/model-runtime': resolve('packages/model-runtime/src/index.ts'),
            '@cherrystudio/web-search/catalog': resolve('packages/web-search/src/catalog.ts'),
            '@cherrystudio/web-search': resolve('packages/web-search/src/index.ts'),
            '@cherrystudio/cherry-avatar': resolve('packages/cherry-avatar/src/index.ts')
          }
        },
        test: {
          name: 'preload',
          environment: 'node',
          // vitest shards per (groupOrder, pool) bucket and rejects buckets smaller
          // than the shard count; preload's single test file must share main's forks
          // pool (CI always runs it alongside main) instead of crashing --shard=i/3.
          pool: 'forks',
          include: ['src/preload/**/*.{test,spec}.ts', 'src/preload/**/__tests__/**/*.{test,spec}.ts']
        }
      },
      // provider-registry 包单元测试配置
      {
        extends: true,
        resolve: {
          alias: {
            '@shared': resolve('src/shared'),
            '@cherrystudio/provider-registry/data': resolve('packages/provider-registry/src/bundled-catalog'),
            '@cherrystudio/provider-registry/node': resolve('packages/provider-registry/src/registry-loader'),
            '@cherrystudio/provider-registry': resolve('packages/provider-registry/src'),
            '@cherrystudio/web-search/catalog': resolve('packages/web-search/src/catalog.ts'),
            '@cherrystudio/web-search': resolve('packages/web-search/src/index.ts'),
            '@cherrystudio/cherry-avatar': resolve('packages/cherry-avatar/src/index.ts')
          }
        },
        test: {
          name: 'provider-registry',
          environment: 'node',
          include: [
            'packages/provider-registry/**/*.{test,spec}.{ts,tsx}',
            'packages/provider-registry/**/__tests__/**/*.{test,spec}.{ts,tsx}'
          ]
        }
      },
      {
        extends: true,
        test: {
          name: 'system-speech',
          environment: 'node',
          include: ['native/system-speech/tests/**/*.test.ts']
        }
      },
      {
        extends: true,
        test: {
          name: 'sandbox',
          environment: 'node',
          include: ['packages/sandbox/tests/**/*.test.ts'],
          exclude: ['packages/sandbox/tests/acceptance/**'],
          testTimeout: 15000
        }
      },
      // packages/ui 单元测试配置
      {
        extends: true,
        resolve: {
          alias: {
            '@cherrystudio/ui': resolve(__dirname, 'packages/ui/src'),
            '@test-mocks': resolve(__dirname, 'tests/__mocks__')
          }
        },
        test: {
          name: 'ui',
          environment: 'node',
          include: [
            'packages/ui/scripts/**/*.{test,spec}.{ts,tsx}',
            'packages/ui/src/**/*.{test,spec}.{ts,tsx}',
            'packages/ui/src/**/__tests__/**/*.{test,spec}.{ts,tsx}'
          ]
        }
      },
      {
        extends: true,
        test: {
          name: 'web-search',
          environment: 'node',
          include: ['packages/web-search/src/**/__tests__/**/*.test.ts']
        }
      },
      {
        extends: true,
        resolve: {
          alias: [
            {
              find: '@cherrystudio/plugin-sdk/build',
              replacement: resolve(__dirname, 'packages/plugin-sdk/src/shared/hostImports.ts')
            },
            {
              find: /^@cherrystudio\/plugin-sdk\/gen-ui(?:\/jsx(?:-dev)?-runtime)?$/,
              replacement: resolve(__dirname, 'packages/plugin-sdk/src/server/genUi.ts')
            },
            {
              find: '@cherrystudio/plugin-sdk/server/agent',
              replacement: resolve(__dirname, 'packages/plugin-sdk/src/server/agent/index.ts')
            },
            {
              find: '@cherrystudio/plugin-sdk/server',
              replacement: resolve(__dirname, 'packages/plugin-sdk/src/server/index.ts')
            },
            {
              find: '@cherrystudio/plugin-sdk/page/react',
              replacement: resolve(__dirname, 'packages/plugin-sdk/src/page/react.ts')
            },
            {
              find: '@cherrystudio/plugin-sdk/page',
              replacement: resolve(__dirname, 'packages/plugin-sdk/src/page/index.ts')
            },
            {
              find: '@cherrystudio/plugin-sdk/api',
              replacement: resolve(__dirname, 'packages/plugin-sdk/src/api/index.ts')
            },
            {
              find: '@cherrystudio/plugin-sdk',
              replacement: resolve(__dirname, 'packages/plugin-sdk/src/shared/index.ts')
            },
            { find: '@cherrystudio/ui', replacement: resolve(__dirname, 'packages/ui/src') }
          ]
        },
        test: {
          name: 'plugins',
          environment: 'node',
          include: [
            'packages/plugin-cli/tests/**/*.test.ts',
            'plugins/*/tests/**/*.test.ts',
            'plugins/*/src/server/**/__tests__/**/*.test.ts',
            'plugins/*/src/ui/**/__tests__/**/*.test.{ts,tsx}',
            'plugins/*/src/worker/**/__tests__/**/*.test.{ts,tsx}'
          ]
        }
      },
      {
        extends: true,
        test: {
          name: 'model-runtime',
          environment: 'node',
          include: ['packages/model-runtime/src/**/__tests__/**/*.test.ts']
        }
      },
      ...[
        ['agent-runtime', 'tests'],
        ['agent-runtime-pi', 'tests'],
        ['agent-runtime-pi-acp', 'tests'],
        ['agent-runtime-pi-durable', 'tests'],
        ['agent-runtime-acp', 'tests'],
        ['agent-runtime-codex', 'tests'],
        ['agent-runtime-cursor', 'tests'],
        ['agent-runtime-claude-code', 'tests'],
        ['ai-sdk-provider', 'src'],
        ['cherry-avatar', 'src'],
        ['remote-protocol', 'tests'],
        ['remote-transport', 'tests'],
        ['gen-ui-protocol', 'tests'],
        ['protocol', 'tests'],
        ['plugin-sdk', 'tests'],
        ['docs-content-mapper', 'tests']
      ].map(([name, directory]) => ({
        extends: true as const,
        test: {
          name,
          environment: 'node' as const,
          include: [`packages/${name}/${directory}/**/*.{test,spec}.{ts,tsx}`]
        }
      }))
    ],
    // 全局共享配置
    globals: true,
    setupFiles: [],
    exclude: ['**/node_modules/**', '**/dist/**', '**/out/**', '**/build/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov', 'text-summary'],
      exclude: [
        '**/node_modules/**',
        '**/dist/**',
        '**/out/**',
        '**/build/**',
        '**/coverage/**',
        '**/tests/**',
        '**/.yarn/**',
        '**/.cursor/**',
        '**/.vscode/**',
        '**/.github/**',
        '**/.husky/**',
        '**/*.d.ts',
        '**/types/**',
        '**/__tests__/**',
        '**/*.{test,spec}.{ts,tsx}',
        '**/*.config.{js,ts}'
      ]
    },
    testTimeout: 20000,
    pool: 'threads',
    maxWorkers
  }
})
