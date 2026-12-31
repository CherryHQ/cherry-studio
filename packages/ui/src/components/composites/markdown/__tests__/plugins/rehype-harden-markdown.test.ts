import type { Element, Root } from 'hast'
import type { Position } from 'unist'
import { visit } from 'unist-util-visit'
import { describe, expect, it } from 'vitest'

import { type HardenPlugin, rehypeHardenMarkdown } from '../../plugins/rehype-harden-markdown'

const pos = (startLine: number, startOffset: number, endLine = startLine, endOffset = startOffset + 10): Position => ({
  start: { line: startLine, column: 1, offset: startOffset },
  end: { line: endLine, column: 11, offset: endOffset }
})

function cloneWithoutPositions(node: Root): Root {
  const cloneNode = (current: unknown): unknown => {
    if (!current || typeof current !== 'object') return current
    const record = current as Record<string, unknown>
    const copy: Record<string, unknown> = { type: record.type }
    if (typeof record.tagName === 'string') copy.tagName = record.tagName
    if (typeof record.value === 'string') copy.value = record.value
    if (record.properties && typeof record.properties === 'object') {
      copy.properties = { ...(record.properties as Record<string, unknown>) }
    }
    if (Array.isArray(record.children)) {
      copy.children = record.children.map(cloneNode)
    }
    return copy
  }
  return cloneNode(node) as Root
}

function createSampleTree(): Root {
  return {
    type: 'root',
    children: [
      {
        type: 'element',
        tagName: 'p',
        properties: {},
        position: pos(1, 0),
        children: [{ type: 'text', value: 'Summary paragraph' }]
      },
      {
        type: 'element',
        tagName: 'ul',
        properties: {},
        children: [
          {
            type: 'element',
            tagName: 'li',
            properties: {},
            position: pos(3, 20),
            children: [{ type: 'text', value: 'First item' }]
          },
          {
            type: 'element',
            tagName: 'li',
            properties: { className: ['task-list-item'] },
            position: pos(4, 35),
            children: [
              {
                type: 'element',
                tagName: 'input',
                properties: { type: 'checkbox', disabled: true, dataCherryPosition: 99 },
                children: []
              },
              { type: 'text', value: ' Task item' }
            ]
          },
          {
            type: 'element',
            tagName: 'li',
            properties: {},
            position: pos(5, 55),
            children: [
              {
                type: 'element',
                tagName: 'input',
                properties: { type: 'checkbox' },
                position: pos(5, 60),
                children: []
              }
            ]
          }
        ]
      },
      {
        type: 'element',
        tagName: 'table',
        properties: {},
        position: pos(7, 80, 9, 120),
        children: []
      },
      {
        type: 'element',
        tagName: 'code',
        properties: {},
        position: pos(11, 130, 13, 150),
        children: [{ type: 'text', value: 'const x = 1' }]
      }
    ]
  }
}

function collectElements(tree: Root, tagName: string): Element[] {
  const matched: Element[] = []
  visit(tree, 'element', (node) => {
    if (node.tagName === tagName) matched.push(node)
  })
  return matched
}

describe('rehypeHardenMarkdown', () => {
  it('handles plain lists and restores positions when harden mutates in place and returns undefined', () => {
    const inPlaceHarden: ReturnType<HardenPlugin> = () => {
      // Simulates unified transformers (including rehype-harden < 1.1.12) that mutate in place and return void.
    }

    const tree = createSampleTree()
    const transform = rehypeHardenMarkdown({ harden: inPlaceHarden, preserveRelativeImageSrcs: false })
    const result = transform(tree, {} as never)

    expect(result).toBe(tree)

    const listItems = collectElements(result, 'li')
    expect(listItems.map((node) => node.position)).toEqual([pos(3, 20), pos(4, 35), pos(5, 55)])

    const inputs = collectElements(result, 'input')
    expect(inputs[0].position).toBeUndefined()
    expect(inputs[1].position).toEqual(pos(5, 60))

    expect(collectElements(result, 'p')[0].position).toEqual(pos(1, 0))
    expect(collectElements(result, 'table')[0].position).toEqual(pos(7, 80, 9, 120))
    expect(collectElements(result, 'code')[0].position).toEqual(pos(11, 130, 13, 150))

    visit(result, 'element', (node) => {
      expect(node.properties).not.toHaveProperty('dataCherryPosition')
    })
  })

  it('restores positions on cloned trees while keeping synthetic GFM checkboxes positionless', () => {
    const cloningHarden: ReturnType<HardenPlugin> = (tree) => cloneWithoutPositions(tree)

    const tree = createSampleTree()
    const transform = rehypeHardenMarkdown({ harden: cloningHarden, preserveRelativeImageSrcs: false })
    const result = transform(tree, {} as never)

    expect(result).not.toBe(tree)

    const listItems = collectElements(result, 'li')
    expect(listItems.map((node) => node.position)).toEqual([pos(3, 20), pos(4, 35), pos(5, 55)])

    const inputs = collectElements(result, 'input')
    expect(inputs[0].position).toBeUndefined()
    expect(inputs[1].position).toEqual(pos(5, 60))

    expect(collectElements(result, 'p')[0].position).toEqual(pos(1, 0))
    expect(collectElements(result, 'table')[0].position).toEqual(pos(7, 80, 9, 120))
    expect(collectElements(result, 'code')[0].position).toEqual(pos(11, 130, 13, 150))

    visit(result, 'element', (node) => {
      expect(node.properties).not.toHaveProperty('dataCherryPosition')
    })
  })
})
