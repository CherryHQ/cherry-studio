import * as z from 'zod'

import type { MenuId } from '@cherrystudio/protocol/ui/menu'

export const pluginApiVersion = 1
const id = z.string().regex(/^(?!__proto__$|constructor$|prototype$)[a-zA-Z0-9_-]{1,128}$/)
const label = z.string().min(1).max(256)
const choice = z.strictObject({ label, value: label })
const schema = z.strictObject({
  fields: z
    .array(
      z.strictObject({
        key: id,
        label,
        type: z.enum(['text', 'select', 'boolean']),
        required: z.boolean().optional(),
        options: z.array(choice).max(100).optional()
      })
    )
    .max(32)
})
const suffix = z.string().regex(/^[\w.-]+$/)
const location = z.union([
  z.enum([
    'command.palette',
    'chat.input.toolbar',
    'chat.input.tools.context',
    'chat.message.context',
    'resource.context'
  ]),
  z.templateLiteral(['topic.', suffix]),
  z.templateLiteral(['agent.session.', suffix]),
  z.templateLiteral(['agent.message.', suffix]),
  z.templateLiteral(['plugin.', suffix, '.', id])
]) satisfies z.ZodType<MenuId>
export type PluginMenuLocation = z.infer<typeof location>

const common = {
  location,
  label,
  group: id.optional(),
  order: z.number().optional(),
  when: label.optional(),
  precondition: label.optional(),
  toggled: label.optional(),
  disabledReason: label.optional(),
  iconKey: z.enum(['copy', 'open', 'search', 'settings', 'folder', 'edit', 'plus', 'check']).optional()
}
const menu = z.strictObject({ ...common, command: id, args: z.json().optional() })
const submenu = z.strictObject({ ...common, submenu: id, collapseSingle: z.boolean().optional() })
export const pluginResources = z.record(
  z.string().regex(/^[a-zA-Z]{2,3}(?:[-_][a-zA-Z]{2,4})?$/),
  z.record(z.string().min(1).max(256), z.string().max(8192))
)
export const pluginSettings = z.strictObject({
  titleKey: label,
  schema: z
    .array(
      z.strictObject({
        key: id,
        type: z.enum(['boolean', 'string', 'number', 'select']),
        labelKey: label,
        defaultValue: z.json(),
        options: z.array(z.strictObject({ value: label, labelKey: label })).optional()
      })
    )
    .max(64)
})
export function createPluginManifestSchema(pluginIdPattern: RegExp) {
  const base = {
    id: z.string().regex(pluginIdPattern),
    engines: z.strictObject({ cherry: z.int().min(1).max(pluginApiVersion) })
  }
  const data = {
    i18n: pluginResources.optional(),
    settings: pluginSettings.optional(),
    themes: z
      .array(z.strictObject({ id, label, colors: z.record(id, z.string().regex(/^#[a-fA-F0-9]{6,8}$/)) }))
      .max(8)
      .optional()
  }
  const declarativeView = z.strictObject({ mode: z.literal('declarative'), entry: z.string().min(1).max(16384) })
  const panel = { id, title: label }
  const declarative = {
    panels: z
      .array(z.strictObject({ ...panel, view: declarativeView }))
      .max(8)
      .optional(),
    ...data,
    workspaceOptions: z
      .array(z.strictObject({ id, provisionerId: id, schema }))
      .max(16)
      .optional()
  }
  const executable = {
    ...declarative,
    commands: z
      .array(z.strictObject({ id, titleKey: label, when: label.optional(), replaces: label.optional() }))
      .max(64)
      .optional(),
    menus: z.array(menu).max(128).optional(),
    submenus: z.array(submenu).max(32).optional(),
    keybindings: z
      .array(z.strictObject({ command: id, key: label, when: label.optional() }))
      .max(64)
      .optional()
  }
  return z.discriminatedUnion('execution', [
    z.strictObject({ ...base, execution: z.literal('data'), contributes: z.strictObject(data) }),
    z.strictObject({ ...base, execution: z.literal('declarative'), contributes: z.strictObject(declarative) }),
    z.strictObject({
      ...base,
      execution: z.literal('sandboxed-ui'),
      contributes: z.strictObject({
        ...declarative,
        panels: z
          .array(
            z.strictObject({
              ...panel,
              view: z.discriminatedUnion('mode', [
                declarativeView,
                z.strictObject({
                  mode: z.literal('webview'),
                  entry: z.string().min(1).max(65536),
                  whenHidden: z.enum(['close', 'keep']).optional()
                })
              ])
            })
          )
          .max(8)
          .optional()
      })
    }),
    z.strictObject({
      ...base,
      execution: z.literal('trusted-worker'),
      contributes: z.strictObject({
        ...executable,
        hooks: z
          .array(z.strictObject({ id: label, onError: z.enum(['pass', 'deny']) }))
          .max(64)
          .optional()
      })
    })
  ])
}
