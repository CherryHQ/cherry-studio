import type { GenUiComponentName } from '@cherrystudio/gen-ui-protocol'

/** JSX type interface for data-only trees. HTML elements belong to a separate page. */
export type IntrinsicElements = Record<string, never>
export type IntrinsicAttributes = { key?: string }
export type ElementChildrenAttribute = { children: unknown }

export interface Element {
  id?: string
  type: GenUiComponentName
  props: object
  children?: Element[]
}
