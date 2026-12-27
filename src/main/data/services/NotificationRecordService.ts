import { and, count, eq, gt, isNull, lte, ne, or, sql } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { appStateTable } from '@data/db/schemas/appState'
import { notificationRecordTable as table } from '@data/db/schemas/notificationRecord'
import type { DbOrTx } from '@data/db/types'
import {
  ListNotificationsQuerySchema,
  type ListNotificationsQuery,
  type NotificationPage
} from '@shared/data/api/schemas/notifications'
import type { NotificationRecord, NotificationTarget } from '@shared/data/types/notification'
import type { ConversationNavigationTarget } from '@shared/types/navigation'

import { asNumericKey, decodeListCursor, encodeCursor, keysetOrdering } from './utils/keysetCursor'

export type CreateNotificationRecordInput = Pick<
  NotificationRecord,
  'eventKey' | 'category' | 'kind' | 'title' | 'message' | 'createdAt'
> & { target?: NotificationTarget | null; readAt?: number | null }

type NotificationListOptions = {
  /** Legacy conversation records stay stored for activation, but never appear in the center. */
  excludeConversationTargets?: boolean
}

export type TaskResultConsumption = {
  consumed: boolean
  record: NotificationRecord | null
}

/** How long a notification stays visible; older records wait for the daily sweep. */
export const NOTIFICATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const visible = () => and(isNull(table.dismissedAt), gt(table.createdAt, Date.now() - NOTIFICATION_RETENTION_MS))
const excludeConversationTargets = () => sql`json_extract(${table.target}, '$.kind') IS NOT 'conversation'`
const notifyChanged = () =>
  notifyDataApiDataChange([
    { endpoint: '/notifications', kind: 'membership' },
    { endpoint: '/notifications/unread-count' },
    { endpoint: '/notifications/:id' }
  ])

class NotificationRecordService {
  private get db() {
    return application.get('DbService').getDb()
  }

  create(input: CreateNotificationRecordInput): NotificationRecord | null {
    const record = this.createTx(this.db, input)
    if (record) notifyChanged()
    return record
  }

  /** Keep the consumption tombstone after dismissal or history expiry, including suppressed outcomes. */
  consumeTaskResult(eventKey: string, input: CreateNotificationRecordInput | null): TaskResultConsumption {
    const outcome = application.get('DbService').withWriteTx((tx) => {
      const consumed = tx
        .insert(appStateTable)
        .values({ key: `notification:consumed:${eventKey}`, value: true })
        .onConflictDoNothing()
        .returning({ key: appStateTable.key })
        .get()
      return { consumed: !!consumed, record: consumed && input ? this.createTx(tx, input) : null }
    })
    if (outcome.record) notifyChanged()
    return outcome
  }

  private createTx(db: DbOrTx, input: CreateNotificationRecordInput): NotificationRecord | null {
    if (input.createdAt <= Date.now() - NOTIFICATION_RETENTION_MS) return null
    const insert = db.insert(table).values({ ...input, target: input.target ?? null })
    const write =
      input.category === 'official' && input.kind === 'announcement'
        ? insert.onConflictDoUpdate({
            target: table.eventKey,
            set: { title: input.title, message: input.message, target: input.target ?? null },
            setWhere: and(
              eq(table.category, 'official'),
              eq(table.kind, 'announcement'),
              or(
                ne(table.title, input.title),
                ne(table.message, input.message),
                sql`${table.target} IS NOT ${JSON.stringify(input.target ?? null)}`
              )
            )
          })
        : insert.onConflictDoNothing({ target: table.eventKey })
    const record = write.returning().get()
    return record ?? null
  }

  getById(id: string): NotificationRecord | null {
    return (
      this.db
        .select()
        .from(table)
        .where(and(eq(table.id, id), visible()))
        .get() ?? null
    )
  }

  list(query: Partial<ListNotificationsQuery> = {}, options: NotificationListOptions = {}): NotificationPage {
    const { category, cursor: rawCursor, limit } = ListNotificationsQuerySchema.parse(query)
    const ordering = keysetOrdering(table.createdAt, table.id, { major: 'desc', tie: 'desc' })
    const cursor = decodeListCursor(rawCursor, asNumericKey, 'notifications')
    const rows = this.db
      .select()
      .from(table)
      .where(
        and(
          visible(),
          category ? eq(table.category, category) : undefined,
          options.excludeConversationTargets ? excludeConversationTargets() : undefined,
          cursor ? ordering.where(cursor) : undefined
        )
      )
      .orderBy(...ordering.orderBy)
      .limit(limit + 1)
      .all()
    const items = rows.slice(0, limit)
    const last = items.at(-1)
    return { items, nextCursor: rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : undefined }
  }

  unreadCount(options: NotificationListOptions = {}): number {
    return this.db
      .select({ count: count() })
      .from(table)
      .where(
        and(
          visible(),
          isNull(table.readAt),
          options.excludeConversationTargets ? excludeConversationTargets() : undefined
        )
      )
      .get()!.count
  }

  markRead(id: string): void {
    const { changes } = this.db
      .update(table)
      .set({ readAt: Date.now() })
      .where(and(eq(table.id, id), visible(), isNull(table.readAt)))
      .run()
    if (changes) notifyChanged()
  }

  markAllRead(): void {
    const { changes } = this.db
      .update(table)
      .set({ readAt: Date.now() })
      .where(and(visible(), isNull(table.readAt)))
      .run()
    if (changes) notifyChanged()
  }

  /** Marks the conversation's notifications read, including the runs that reported into it. */
  markConversationRead({ conversationType, conversationId }: ConversationNavigationTarget): void {
    const { changes } = this.db
      .update(table)
      .set({ readAt: Date.now() })
      .where(
        and(
          visible(),
          isNull(table.readAt),
          or(
            and(
              sql`json_extract(${table.target}, '$.kind') = 'conversation'`,
              sql`json_extract(${table.target}, '$.conversationType') = ${conversationType}`,
              sql`json_extract(${table.target}, '$.conversationId') = ${conversationId}`
            ),
            conversationType === 'agent'
              ? and(
                  sql`json_extract(${table.target}, '$.kind') = 'scheduled-task'`,
                  sql`json_extract(${table.target}, '$.runId') in (select ${agentTaskRunTable.id} from ${agentTaskRunTable} where ${agentTaskRunTable.reportSessionId} = ${conversationId})`
                )
              : undefined
          )
        )
      )
      .run()
    if (changes) notifyChanged()
  }

  dismiss(id: string): void {
    const { changes } = this.db
      .update(table)
      .set({ dismissedAt: Date.now() })
      .where(and(eq(table.id, id), visible()))
      .run()
    if (changes) notifyChanged()
  }

  purgeExpired(now = Date.now()): void {
    if (
      this.db
        .delete(table)
        .where(lte(table.createdAt, now - NOTIFICATION_RETENTION_MS))
        .run().changes
    )
      notifyChanged()
  }
}

export const notificationRecordService = new NotificationRecordService()
