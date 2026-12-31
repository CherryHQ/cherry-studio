import { harden } from 'rehype-harden'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import remarkGfm from 'remark-gfm'
import type { Pluggable } from 'unified'
import { visit } from 'unist-util-visit'

import type { HardenPlugin } from './plugins/rehype-harden-markdown'
import type { MarkdownSanitizeSchema } from './utils'

export const defaultMarkdownSanitizeSchema: MarkdownSanitizeSchema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), 'tel']
  },
  attributes: {
    ...defaultSchema.attributes,
    code: [...(defaultSchema.attributes?.code ?? []), 'metastring']
  }
} as unknown as MarkdownSanitizeSchema

const defaultHardenOptions = {
  allowedImagePrefixes: ['*'],
  allowedLinkPrefixes: ['*'],
  allowedProtocols: ['*'],
  defaultOrigin: undefined,
  allowDataImages: true
}

export const defaultMarkdownRehypePlugins = {
  raw: rehypeRaw as Pluggable,
  sanitize: [rehypeSanitize, defaultMarkdownSanitizeSchema] as [Pluggable, MarkdownSanitizeSchema],
  harden: [harden, defaultHardenOptions] as [HardenPlugin, Record<string, unknown>]
}

function remarkCodeMeta() {
  return (tree: Parameters<typeof visit>[0]) => {
    visit(tree, 'code', (node: any) => {
      if (!node.meta) return
      const data = (node.data ??= {}) as Record<string, unknown>
      const hProperties = (data.hProperties && typeof data.hProperties === 'object' ? data.hProperties : {}) as Record<
        string,
        unknown
      >
      data.hProperties = { ...hProperties, metastring: node.meta }
    })
  }
}

export const defaultMarkdownRemarkPlugins: Pluggable[] = [
  [remarkGfm, { singleTilde: false }] as Pluggable,
  remarkCodeMeta as Pluggable
]

export const defaultMarkdownUrlTransform = (value: string) => value
