import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'code-highlight': 'src/code-highlight.ts',
    diff: 'src/diff.tsx',
    'code-block': 'src/code-block.ts',
    mermaid: 'src/mermaid.ts',
    chart: 'src/chart.ts',
    'gen-ui': 'src/gen-ui.ts',
    'components/index': 'src/components/index.ts',
    'icons/index': 'src/components/icons/index.ts',
    'icons/providers/index': 'src/components/icons/providers/index.ts',
    'hooks/index': 'src/hooks/index.ts',
    'utils/index': 'src/utils/index.ts'
  },
  outDir: 'dist',
  copy: ['src/styles'],
  format: {
    esm: { platform: 'neutral' },
    cjs: {
      deps: {
        // Bundle eager ESM-only imports so CommonJS consumers can load the UI entries.
        alwaysBundle: [
          '@ai-markdown/engine',
          'color',
          'remark-mark-highlight',
          'remark-definition-list',
          'remark-github-blockquote-alert',
          'remark-gfm',
          'remark-math',
          /^remark-cjk-friendly(?:$|\/)/,
          /^remark-cjk-friendly-gfm-strikethrough(?:$|\/)/,
          'rehype-raw',
          'rehype-sanitize',
          'rehype-harden',
          'rehype-katex',
          'hast-util-to-jsx-runtime',
          'html-url-attributes',
          /^@pierre\/diffs(?:$|\/)/,
          '@pierre/highlights/themes/loader',
          'unified',
          'unist-util-visit'
        ]
      }
    }
  },
  clean: true,
  dts: true,
  tsconfig: 'tsconfig.json',
  deps: {
    neverBundle: ['react', 'react-dom', 'motion', 'tailwindcss']
  }
})
