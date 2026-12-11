import type { Element, Root } from 'hast'
import { visit } from 'unist-util-visit'

function isRelativeImageSrc(src: unknown): src is string {
  return (
    typeof src === 'string' &&
    src.length > 0 &&
    src.trim() === src &&
    !/^[/?#]|^[a-z][a-z0-9+.-]*:|[\\\p{Cc}]|%2f|%5c/iu.test(src)
  )
}

export function createRelativeImagePreservation() {
  const sources = new WeakMap<Element, string>()
  return {
    prepare:
      () =>
      (tree: Root): void => {
        visit(tree, 'element', (node) => {
          if (node.tagName !== 'img' || !isRelativeImageSrc(node.properties.src)) return
          sources.set(node, node.properties.src)
          node.tagName = 'span'
          delete node.properties.src
        })
      },
    restore:
      () =>
      (tree: Root): void => {
        visit(tree, 'element', (node) => {
          const src = sources.get(node)
          if (src === undefined) return
          node.tagName = 'img'
          node.properties.src = src
          sources.delete(node)
        })
      }
  }
}

const LOCAL_IMAGE_SRC_DATA_KEY = '__cherryLocalImageSrc'

type LocalImageElement = Element & {
  data?: NonNullable<Element['data']> & { [LOCAL_IMAGE_SRC_DATA_KEY]?: unknown }
}

function isLocalFileImageUrl(src: string): boolean {
  if (!/^file:\/\//i.test(src)) return false
  try {
    const url = new URL(src)
    return (
      url.protocol === 'file:' &&
      url.hostname === '' &&
      !url.username &&
      !url.password &&
      url.pathname.length > 1 &&
      !url.pathname.startsWith('//')
    )
  } catch {
    return false
  }
}

function isLocalImageSrc(src: unknown): src is string {
  if (typeof src !== 'string' || !src || src.trim() !== src || /[\p{Cc}]/u.test(src)) return false
  if (/^[?#]|^(?:[\\/]{2}|%5c%5c|%2f%2f|%5c\/|\/%5c|%5c%2f|%2f%5c)/i.test(src)) return false
  return (
    isLocalFileImageUrl(src) ||
    /^[a-z]:(?:[\\/]|%5c)/i.test(src) ||
    /^\/[^/]/.test(src) ||
    !/^(?:[\\/]|%5c|%2f|[a-z][a-z0-9+.-]*:)/i.test(src)
  )
}

function isRejectedFileImageSrc(src: string): boolean {
  return !/[\p{Cc}]/u.test(src) && /^(?:file:|[a-z]:|\\|%5c|\/\\|\/%5c|%2f%5c)/i.test(src)
}

export function rehypeStashLocalImages() {
  return (tree: Root): void => {
    visit(tree, 'element', (node: LocalImageElement, index, parent) => {
      const { src, alt } = node.properties
      if (node.tagName !== 'img' || typeof src !== 'string') return
      if (isLocalImageSrc(src)) {
        node.data ??= {} as NonNullable<Element['data']>
        node.data[LOCAL_IMAGE_SRC_DATA_KEY] = src
      } else if (isRejectedFileImageSrc(src) && parent && typeof index === 'number') {
        parent.children[index] = { type: 'text', value: (typeof alt === 'string' ? alt.trim() : '') || src }
      }
    })
  }
}

export function rehypePrepareLocalImages() {
  return (tree: Root): void => {
    visit(tree, 'element', (node: LocalImageElement) => {
      if (node.tagName !== 'img' || typeof node.data?.[LOCAL_IMAGE_SRC_DATA_KEY] !== 'string') return
      node.tagName = 'span'
      delete node.properties.src
    })
  }
}

export function rehypeRestoreLocalImages() {
  return (tree: Root): void => {
    visit(tree, 'element', (node: LocalImageElement) => {
      const src = node.data?.[LOCAL_IMAGE_SRC_DATA_KEY]
      if (node.tagName !== 'span' || typeof src !== 'string') return
      node.tagName = 'img'
      node.properties.src = src
      delete node.data?.[LOCAL_IMAGE_SRC_DATA_KEY]
    })
  }
}
