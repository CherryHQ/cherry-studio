/**
 * PROTOTYPE (eurfelux/gen-ui-state-prototype): local view state for `render_ui`.
 *
 * An input that declares `state` gets three things: `when` on any element, `{expression}` inside any string
 * prop, and Button `set`. Fields whose name is declared in state read and write that value. Inputs without
 * `state` read exactly as before.
 */

import {
  evaluateGenUiExpression,
  GEN_UI_INTERPOLATION,
  genUiExpressionNames,
  type GenUiScope,
  interpolateGenUiString
} from './expression'
import { decodeGenUiElements } from './schema'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The declared state, or undefined for an input without state. */
export function genUiDeclaredState(input: unknown): Record<string, unknown> | undefined {
  if (!isRecord(input)) return undefined
  return isRecord(input.state) ? input.state : undefined
}

function declaredComputed(input: unknown): Record<string, unknown> {
  return isRecord(input) && isRecord(input.computed) ? input.computed : {}
}

/**
 * The scope expressions read: declared state, then the user's changes, then `computed` values in declaration
 * order. A computed value that fails is left out, so expressions that use it stay as written.
 */
export function buildGenUiScope(input: unknown, changes: Readonly<Record<string, unknown>>): GenUiScope | undefined {
  const state = genUiDeclaredState(input)
  if (!state) return undefined
  const scope: Record<string, unknown> = Object.assign(Object.create(null), state, changes)
  for (const [name, source] of Object.entries(declaredComputed(input))) {
    if (typeof source !== 'string' || Object.hasOwn(state, name)) continue
    try {
      scope[name] = evaluateGenUiExpression(source, scope)
    } catch {
      // Still streaming, or written wrong; the write-time checks report the latter.
    }
  }
  return scope
}

function rawElements(input: Record<string, unknown>): unknown[] {
  if (typeof input.elements === 'string') return decodeGenUiElements(input.elements) ?? []
  return Array.isArray(input.elements) ? input.elements : []
}

function resolveValue(value: unknown, scope: GenUiScope, streaming: boolean): unknown {
  if (typeof value === 'string') return interpolateGenUiString(value, scope, { streaming })
  if (Array.isArray(value)) return value.map((item) => resolveValue(item, scope, streaming))
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveValue(item, scope, streaming)]))
  }
  return value
}

/**
 * Applies state to a stored or streaming input: drops elements whose `when` is false (with everything under
 * them) and resolves `{expression}` in props. Returns the input unchanged when it declares no state.
 */
export function applyGenUiState(input: unknown, scope: GenUiScope, { streaming = false } = {}): unknown {
  if (!isRecord(input) || !genUiDeclaredState(input)) return input
  const elements = rawElements(input).filter(isRecord)
  const hidden = new Set<string>()
  const children = new Map<string, string[]>()
  for (const element of elements) {
    if (typeof element.id !== 'string') continue
    if (Array.isArray(element.children)) {
      children.set(
        element.id,
        element.children.filter((child): child is string => typeof child === 'string')
      )
    }
    if (typeof element.when !== 'string') continue
    let shown = false
    try {
      shown = Boolean(evaluateGenUiExpression(element.when, scope))
    } catch {
      // A condition still streaming or written wrong hides its element rather than flashing it.
    }
    if (!shown) hidden.add(element.id)
  }
  const queue = [...hidden]
  while (queue.length > 0) {
    for (const child of children.get(queue.pop()!) ?? []) {
      if (!hidden.has(child)) {
        hidden.add(child)
        queue.push(child)
      }
    }
  }
  // Hidden elements stay listed, marked, so view-level decisions such as wrapping a form in a Card
  // do not flip as the user switches views.
  const resolved = elements.map((element) => {
    const mark = typeof element.id === 'string' && hidden.has(element.id) ? { hidden: true } : {}
    if (!isRecord(element.props)) return { ...element, ...mark }
    const { set, ...rest } = element.props
    const props = resolveValue(rest, scope, streaming) as Record<string, unknown>
    return { ...element, ...mark, props: set === undefined ? props : { ...props, set } }
  })
  return { ...input, elements: resolved }
}

/** Evaluates a Button's `set` against the scope at click time; every expression sees the state before the click. */
export function evaluateGenUiSet(set: Readonly<Record<string, string>>, scope: GenUiScope): Record<string, unknown> {
  const updates: Record<string, unknown> = {}
  for (const [name, source] of Object.entries(set)) {
    try {
      updates[name] = evaluateGenUiExpression(source, scope)
    } catch {
      // Skip an update that cannot be computed; the others still apply.
    }
  }
  return updates
}

const FIELD_TYPES = new Set(['Input', 'Select', 'RadioGroup', 'CheckboxGroup', 'Slider'])

/** Problems with state, `when`, `set` and expressions, checked against the initial state. */
export function collectGenUiStateIssues(input: unknown): string[] {
  if (!isRecord(input)) return []
  const elements = rawElements(input).filter(isRecord)
  const state = genUiDeclaredState(input)
  const issues: string[] = []
  if (!state) {
    if (Object.keys(declaredComputed(input)).length > 0) issues.push('"computed" needs "state" declared before it.')
    for (const element of elements) {
      const set = isRecord(element.props) ? element.props.set : undefined
      if (typeof element.when === 'string' || set !== undefined) {
        issues.push(
          `Element "${String(element.id)}" uses when or set, so declare their names in "state" before "elements".`
        )
      }
    }
    return issues
  }
  const fieldNames = new Set(
    elements
      .filter((element) => FIELD_TYPES.has(String(element.type)) && isRecord(element.props))
      .map((element) => String((element.props as Record<string, unknown>).name))
  )
  // Initial values of state and computed, built in order so each computed sees only the names before it.
  const initial: Record<string, unknown> = Object.assign(Object.create(null), state)
  const check = (where: string, source: string, { allowFields = false } = {}) => {
    let names: string[]
    try {
      names = genUiExpressionNames(source)
    } catch (error) {
      issues.push(`${where}: cannot parse "${source}" (${(error as Error).message}).`)
      return
    }
    const unknown = names.filter((name) => !Object.hasOwn(initial, name) && !(allowFields && fieldNames.has(name)))
    if (unknown.length > 0) {
      issues.push(
        `${where}: "${source}" uses ${unknown.map((name) => `"${name}"`).join(', ')}, which state and the computed ` +
          'names before it do not declare.'
      )
      return
    }
    try {
      evaluateGenUiExpression(source, initial)
    } catch (error) {
      if (!allowFields) issues.push(`${where}: "${source}" fails with the initial state (${(error as Error).message}).`)
    }
  }
  const walkStrings = (where: string, value: unknown, allowFields: boolean): void => {
    if (typeof value === 'string') {
      for (const [, source] of value.matchAll(GEN_UI_INTERPOLATION)) {
        // Braces that are not an expression, such as code in a Text, stay literal.
        try {
          genUiExpressionNames(source)
        } catch {
          continue
        }
        check(where, source, { allowFields })
      }
    } else if (Array.isArray(value)) value.forEach((item) => walkStrings(where, item, allowFields))
    else if (isRecord(value)) Object.values(value).forEach((item) => walkStrings(where, item, allowFields))
  }
  for (const [name, source] of Object.entries(declaredComputed(input))) {
    const where = `computed.${name}`
    if (Object.hasOwn(state, name)) {
      issues.push(`${where}: "${name}" is already a state name; pick another name.`)
      continue
    }
    if (typeof source !== 'string') {
      issues.push(`${where} must be an expression string.`)
      continue
    }
    const before = issues.length
    check(where, source)
    if (issues.length > before) continue
    initial[name] = evaluateGenUiExpression(source, initial)
  }
  for (const element of elements) {
    const where = `Element "${String(element.id)}"`
    if (typeof element.when === 'string') check(`${where} when`, element.when)
    if (!isRecord(element.props)) continue
    const { set, message, ...props } = element.props
    walkStrings(where, props, false)
    if (message !== undefined) walkStrings(`${where} message`, message, true)
    if (set !== undefined) {
      if (!isRecord(set)) {
        issues.push(`${where} set must map state names to expressions.`)
        continue
      }
      for (const [name, source] of Object.entries(set)) {
        if (!Object.hasOwn(state, name)) {
          const computed = Object.hasOwn(initial, name) ? ' (it is computed; set the state it comes from)' : ''
          issues.push(`${where} set: "${name}" is not declared in state${computed}.`)
        }
        if (typeof source === 'string') check(`${where} set.${name}`, source)
        else issues.push(`${where} set.${name} must be an expression string, such as "${name} + 1".`)
      }
    }
    if (element.type === 'Button' && set === undefined && message === undefined) {
      issues.push(`Button "${String(element.id)}" needs a message, a set, or both.`)
    }
    if (
      element.type === 'Slider' &&
      typeof element.props.name === 'string' &&
      Object.hasOwn(state, element.props.name)
    ) {
      if (typeof state[element.props.name] !== 'number') {
        issues.push(
          `Slider "${String(element.id)}" is bound to state "${element.props.name}", which must start as a number.`
        )
      }
    }
  }
  return issues
}
