import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { v7 as uuid } from 'uuid'

import type { RedactionCategory } from '@shared/data/types/redaction'

// Separate insertion order from public IDs so imported rules keep their original priority.
const entryColumns = () => ({
  position: integer().primaryKey({ autoIncrement: true }),
  id: text().notNull().unique().$defaultFn(uuid)
})

export const redactionRuleTable = sqliteTable('redaction_rule', {
  ...entryColumns(),
  name: text().notNull(),
  pattern: text().notNull(),
  isRegex: integer({ mode: 'boolean' }).notNull(),
  category: text().$type<RedactionCategory>().notNull(),
  enabled: integer({ mode: 'boolean' }).notNull()
})

export const redactionWhitelistTable = sqliteTable('redaction_whitelist', {
  ...entryColumns(),
  value: text().notNull().unique(),
  note: text(),
  createdAt: integer()
    .notNull()
    .$defaultFn(() => Date.now())
})
