import { readdirSync, readFileSync } from 'node:fs'

import { defineConfig } from 'vite'

import { cherryPlugin } from '@cherrystudio/plugin-cli/vite'

import manifest from './plugin.json' with { type: 'json' }

const namespace = 'com.cherryai.studio'
const { native } = manifest.extensions[namespace]
const languages = Object.fromEntries(
  readdirSync('src/locales')
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => {
      const catalog = JSON.parse(readFileSync('src/locales/' + file, 'utf8'))
      const labels = Object.entries(catalog).filter(([key]) =>
        /^(common\.|details\.pr\.|dialog\.|header\.(menu\.|quick\.(create_pr|view_pr)$)|inbox\.|issues\.|panel\.title|plugin\.(title|description)|setup\.|pr\.(checks|state)\.|settings\.|sidebar\.|workspace\.)/.test(
          key
        )
      )
      return [file.slice(0, -5), Object.fromEntries(labels)]
    })
)

export default defineConfig({
  publicDir: false,
  envDir: false,
  define: {
    __GITHUB_LIVE__: 'false',
    __GITHUB_RELEASE__: JSON.stringify({ id: manifest.name, version: manifest.version }),
    __GITHUB_LABELS__: JSON.stringify(languages)
  },
  plugins: [
    cherryPlugin(),
    {
      name: 'github-release',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'plugin.json', source: readFileSync('plugin.json') })
        for (const [name, source] of Object.entries({
          'icon.svg': 'github-plugin.svg',
          'issues.svg': 'launchpad-issues.svg',
          'pr-review.svg': 'launchpad-pr-review.svg'
        }))
          this.emitFile({
            type: 'asset',
            fileName: namespace + '/assets/' + name,
            source: readFileSync('src/ui/assets/' + source)
          })
        for (const route of ['detail', 'inbox', 'issues', 'create']) {
          this.emitFile({
            type: 'asset',
            fileName: namespace + '/apps/' + route + '.html',
            source: readFileSync('src/page.html')
          })
        }
      }
    }
  ],
  build: {
    outDir: process.env.CHERRY_PLUGIN_OUT_DIR ?? 'dist',
    emptyOutDir: !process.env.CHERRY_PLUGIN_OUT_DIR,
    target: 'es2022',
    minify: false,
    lib: {
      entry: 'src/server/official.ts',
      formats: ['es'],
      fileName: () => native.server.slice(2)
    },
    rolldownOptions: { output: { codeSplitting: false } }
  }
})
