import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  getJSDocTags,
  getTextOfJSDocComment,
  type InterfaceDeclaration,
  type TypeAliasDeclaration,
  type Node
} from '@typescript/native/ast'
import {
  isIdentifier,
  isInterfaceDeclaration,
  isMethodSignatureDeclaration,
  isParameterDeclaration,
  isPropertySignatureDeclaration,
  isTypeAliasDeclaration,
  isTypeReferenceNode
} from '@typescript/native/ast/is'
import { API } from '@typescript/native/sync'
import { afterAll, assert, describe, expect, it } from 'vitest'

const PORTS = fileURLToPath(new URL('../../src/behavior/ports/', import.meta.url))
const api = new API()
afterAll(() => api.close())
const files = readdirSync(PORTS)
  .filter((name) => name.endsWith('.ts'))
  .map((name) => api.createSourceFile(join(PORTS, name), readFileSync(join(PORTS, name), 'utf8')))
const HARNESS_NOUNS = new Set(['hook', 'commit', 'session', 'task', 'extension', 'durable', 'pi'])
/** Ports the design assigns keys or waits to (design §6). */
const KEYS_AND_WAITS: Readonly<Record<string, readonly ('keys' | 'waits')[]>> = {
  Ledger: ['keys'],
  Turns: ['keys', 'waits'],
  Helpers: ['keys', 'waits'],
  JobHandler: ['keys'],
  Waits: ['waits'],
  Memory: ['keys'],
  GateHandlers: ['keys', 'waits'],
  Approvals: ['keys', 'waits'],
  Questions: ['keys', 'waits'],
  Verifier: ['keys', 'waits'],
  OutputStore: ['keys']
}

const segments = (name: string) =>
  name
    .split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((s) => s.toLowerCase())

function identifiers(): string[] {
  const names: string[] = []
  const visit = (node: Node): void => {
    if (
      (isInterfaceDeclaration(node) ||
        isTypeAliasDeclaration(node) ||
        isPropertySignatureDeclaration(node) ||
        isMethodSignatureDeclaration(node) ||
        isParameterDeclaration(node)) &&
      isIdentifier(node.name)
    )
      names.push(node.name.text)
    node.forEachChild(visit)
  }
  for (const file of files) visit(file.sourceFile)
  return names
}

function portInterfaces() {
  const declared = new Map<string, InterfaceDeclaration | TypeAliasDeclaration>()
  for (const file of files)
    for (const statement of file.sourceFile.statements)
      if (isInterfaceDeclaration(statement) || isTypeAliasDeclaration(statement))
        declared.set(statement.name.text, statement)
  const port = (name: string) => {
    const node = declared.get(name)
    assert(node, name)
    return node
  }
  const callbacks = ['JobHandler', 'GateHandlers', 'RequestMeterHandler', 'LifecycleHandlers', 'ToolDefinition'].map(
    port
  )
  const outbound = ['BoundPorts', 'HostPorts', 'ThreadHost'].flatMap((group) => {
    const ports = declared.get(group)
    assert(ports && isInterfaceDeclaration(ports), group)
    return ports.members
      .filter(isPropertySignatureDeclaration)
      .filter((member) => !(isIdentifier(member.name) && member.name.text === 'settings'))
      .map((member) => {
        assert(isPropertySignatureDeclaration(member) && member.type && isTypeReferenceNode(member.type))
        assert(isIdentifier(member.type.typeName))
        return port(member.type.typeName.text)
      })
  })
  return [...outbound, ...callbacks]
}

const tagTexts = (node: Node, tag: string) =>
  getJSDocTags(node)
    .filter((t) => t.tagName.text === tag)
    .map((t) => getTextOfJSDocComment(t.comment)?.trim() ?? '')

describe('port naming and documentation', () => {
  // Catches a port, method or parameter named after one harness's primitive (a Durable task, a Pi session or hook,
  // a commit), which would leak that harness's model into core and orchestration.
  it('uses no harness noun in any identifier', () => {
    expect(identifiers().filter((name) => segments(name).some((s) => HARNESS_NOUNS.has(s)))).toEqual([])
  })

  // Catches a port added without saying how Durable and the fake implement it, or without the keys and
  // waits the design assigns it, which leaves an adapter author guessing.
  it('documents every port for each harness, with its keys and waits', () => {
    const ports = portInterfaces()
    const gaps = ports.flatMap((port) => {
      const name = port.name.text
      const harnesses = tagTexts(port, 'harness').map((text) => text.split(/\s+/)[0])
      return [
        ...['durable', 'fake']
          .filter((harness) => harnesses.filter((h) => h === harness).length !== 1)
          .map((harness) => `${name}: @harness ${harness}`),
        ...(KEYS_AND_WAITS[name] ?? [])
          .filter((tag) => !tagTexts(port, tag).some((text) => text !== ''))
          .map((tag) => `${name}: @${tag}`)
      ]
    })
    expect(gaps).toEqual([])
  })
})
