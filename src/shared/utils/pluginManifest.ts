import * as z from 'zod'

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
export function createPluginManifestSchema(pluginIdPattern: RegExp, reservedSetting: string) {
  const base = {
    id: z.string().regex(pluginIdPattern),
    engines: z.strictObject({ cherry: z.int().min(1).max(pluginApiVersion) })
  }
  const data = {
    i18n: pluginResources.optional(),
    settings: pluginSettings.refine(({ schema }) => schema.every(({ key }) => key !== reservedSetting)).optional(),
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
    })
  ])
}
