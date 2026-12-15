import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'code-highlight': 'src/code-highlight.ts',
    'code-block': 'src/code-block.ts',
    mermaid: 'src/mermaid.ts',
    chart: 'src/chart.ts',
    'gen-ui': 'src/gen-ui.ts',
    'components/index': 'src/components/index.ts',
    'components/composites/justified-paragraph': 'src/components/composites/justified-paragraph.tsx',
    'icons/index': 'src/components/icons/index.ts',
    'icons/providers/index': 'src/components/icons/providers/index.ts',
    'hooks/index': 'src/hooks/index.ts',
    'utils/index': 'src/utils/index.ts',
    'utils/paragraph-layout': 'src/utils/paragraph-layout.ts'
  },
  outDir: 'dist',
  format: ['esm', 'cjs'],
  clean: true,
  dts: true,
  tsconfig: 'tsconfig.json',
  deps: {
    // Bundle eager ESM-only imports for CommonJS consumers on Node 18.
    alwaysBundle: [
      /^justif(?:\/|$)/,
      'remark-mark-highlight',
      'remark-definition-list',
      'remark-github-blockquote-alert',
      'streamdown',
      '@streamdown/cjk',
      '@streamdown/math',
      '@pierre/highlights/themes/loader',
      'unified',
      'unist-util-visit'
    ],
    neverBundle: ['react', 'react-dom', 'motion', 'tailwindcss']
  }
})
