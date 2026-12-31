import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { namespace, workerProtocolV2MinSdk } from '@cherrystudio/agent-plugin-format/extension'
import { parseCommunityManifest } from '@cherrystudio/agent-plugin-format/manifest'
import { authoringSchema } from '@cherrystudio/agent-plugin-format/schema'
import { workerProtocolV2 } from '@cherrystudio/agent-plugin-format/workerSlots'
import { workerEntry } from '@cherrystudio/plugin-sdk/build'

const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'

interface Options {
  name?: string
  worker?: boolean
  page?: boolean
  changesets?: boolean
}

export function initProject(root: string, { name = 'alice.notes', worker, page, changesets }: Options) {
  mkdirSync(root, { recursive: true })
  if (readdirSync(root).some((file) => file !== '.git')) throw new Error('Choose an empty directory for the plugin')
  const { sample, plugin } = authoringSchema('community')
  const extension = sample.extensions[namespace]
  const manifest = json({
    ...sample,
    name,
    extensions: {
      [namespace]: {
        ...extension,
        ...(worker && {
          engines: { ...extension.engines, sdk: '^' + workerProtocolV2MinSdk },
          hostAccess: ['ui.worker'],
          workers: {
            protocol: workerProtocolV2,
            views: [{ id: 'notes', entry: workerEntry('notes') }]
          }
        })
      }
    }
  })
  parseCommunityManifest(manifest)

  // pnpm pack rewrites the workspace SDK dependency to the exact release used by this CLI.
  const tool = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const sdk = '@cherrystudio/plugin-sdk'
  const deps = tool.devDependencies
  const project = {
    name,
    version: sample.version,
    private: true,
    type: 'module',
    scripts: {
      build: 'cherry-plugin build',
      dev: 'cherry-plugin build --watch',
      typecheck: 'tsc --noEmit',
      release: 'cherry-plugin release',
      ...(changesets && {
        'version:plugin': 'cherry-plugin validate . && node .changeset/version-plugin.mjs && cherry-plugin validate .'
      })
    },
    devDependencies: {
      [tool.name]: tool.version,
      ...(changesets && { '@changesets/cli': '3.0.3', '@changesets/read': '1.0.1' }),
      [sdk]: tool.dependencies[sdk],
      typescript: deps.typescript,
      vite: deps.vite,
      '@types/node': deps['@types/node'],
      ...((worker || page) && { react: deps.react, '@types/react': deps['@types/react'] }),
      ...(worker && { 'react-reconciler': deps['react-reconciler'] }),
      ...(page && {
        'react-dom': deps['react-dom'],
        '@types/react-dom': deps['@types/react-dom'],
        '@tailwindcss/vite': deps['@tailwindcss/vite']
      })
    }
  }
  const entries = {
    server: 'src/server.tsx',
    ...(worker && { workers: { notes: 'src/summary.tsx' } }),
    ...(page && { page: { react: 'src/page.tsx' } })
  }
  const files: Record<string, string> = {
    'package.json': json(project),
    'plugin.json': manifest,
    'community.schema.json': json(plugin),
    '.vscode/settings.json': json({
      'json.schemas': [{ fileMatch: ['/plugin.json'], url: './community.schema.json' }]
    }),
    'tsconfig.json': json({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        resolveJsonModule: true,
        jsx: 'react-jsx',
        strict: true,
        noEmit: true,
        types: ['node', ...(worker || page ? ['react'] : [])]
      },
      include: ['src', 'vite.config.ts']
    }),
    'vite.config.ts': `import { definePluginConfig } from '@cherrystudio/plugin-cli/vite'\n\nexport default definePluginConfig(${JSON.stringify(entries, null, 2)})\n`,
    'src/server.tsx': server(worker, page),
    '.gitignore': 'node_modules/\ndist/\n*.tgz\n',
    'README.md': `# ${name}\n\nRead a short note in the session overview.\n\nRun \`pnpm install\`, then \`pnpm dev\` to rebuild on changes. Check the npm scope in \`plugin.json\` before release.\n`,
    'README.zh.md': `# ${name}\n\n在会话概览中查看一条简短的笔记。\n\n运行 \`pnpm install\`，再运行 \`pnpm dev\` 监听修改并重新构建。发布前请核对 \`plugin.json\` 中的 npm 作用域。\n`,
    'CHANGELOG.md': `# Changes\n\n## ${sample.version}\n\n- Show a note in the session overview.\n`,
    'CHANGELOG.zh.md': `# 版本历史\n\n## ${sample.version}\n\n- 在会话概览中显示笔记。\n`
  }
  const template = (file: string) => readFileSync(new URL('../templates/' + file, import.meta.url), 'utf8')
  if (changesets) {
    files['.changeset/config.json'] = json({
      changelog: false,
      commit: false,
      access: 'public',
      baseBranch: 'main',
      privatePackages: { version: true, tag: false },
      fixed: [],
      linked: [],
      ignore: [],
      updateInternalDependencies: 'patch'
    })
    files['.changeset/version-plugin.mjs'] = template('version-plugin.mjs')
    files['.github/workflows/release.yml'] = template('release.yml').replace('__CLI_VERSION__', tool.version)
    files['.changeset/README.md'] = `# Release a plugin / 发布插件

Commit the pnpm lockfile. Allow GitHub Actions to create pull requests and set your repository's NPM_TOKEN for the author's scope. Save a note like this as .changeset/example.md and merge it into main. Review and merge the generated version PR to publish.

提交 pnpm 锁文件，允许 GitHub Actions 创建拉取请求，在仓库设置中为自己的 npm 作用域配置 NPM_TOKEN。将下面的示例写入 .changeset/example.md 并合入 main。审核并合入自动生成的版本 PR 后才会发布。

~~~md
---
"${name}": patch
---

## en

Show a more compact note.

## zh

精简笔记布局。
~~~
`
  }
  for (const file of ['summary.tsx', 'page.tsx']) {
    if (file === 'summary.tsx' ? worker : page) files['src/' + file] = template(file)
  }
  for (const [file, source] of Object.entries(files)) {
    const path = join(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, source, { flag: 'wx' })
  }
  return { name, root }
}

function server(worker = false, page = false) {
  return `/** @jsxImportSource @cherrystudio/plugin-sdk/gen-ui */
import { genUi, ui } from '@cherrystudio/plugin-sdk/gen-ui'
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { name } from '../plugin.json'

const note = 'Welcome to Cherry Studio'

export default defineServerPlugin({
  id: name,
  setup(ctx) {
    ctx.registerSurfaces({
      declaration: {
        summary: { id: 'notes', labelKey: 'Notes', defaultVisible: true }${page ? ",\n        launchpad: [{ id: 'notes', titleKey: 'Notes', route: 'notes' }]" : ''}
      },
      async identity() { return 'local' },
      async read() {
        return {
          summary: genUi(<ui.Text id="note" text={note} />),${worker ? '\n          viewProps: { summary: { note } },' : ''}
          actions: []
        }
      }${page ? ',\n      async readPage() { return { note } }' : ''}
    })
  }
})
`
}
