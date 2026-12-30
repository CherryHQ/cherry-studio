import { ChevronLeft, ChevronRight } from 'lucide-react'
import { type ReactNode, useEffect, useRef } from 'react'
import { type FieldValues, type UseFormReturn } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  Form,
  FormControl,
  FormField,
  FormItem,
  FormMessage,
  Input,
  ScrollArea
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'

import {
  resourceDialogCloseButtonClassName,
  resourceDialogHeaderClassName,
  resourceDialogTitleClassName
} from './EditDialogShared'

/** The pill look shared by the settings page's drill-in links and compact selects. */
export const settingsPillClassName =
  'h-8 max-w-56 justify-between gap-1.5 rounded-lg border-0 bg-muted/50 px-2.5 font-normal text-[13px] text-foreground shadow-none hover:bg-muted focus-visible:bg-muted aria-expanded:bg-muted dark:bg-muted/50 dark:focus-visible:bg-muted'

const inlineInputClassName =
  'h-auto rounded-lg border-transparent bg-transparent px-2 text-center shadow-none hover:bg-muted/50 focus-visible:border-transparent focus-visible:bg-muted/50 focus-visible:ring-0 focus-visible:outline-none dark:bg-transparent dark:hover:bg-muted/50 dark:focus-visible:bg-muted/50'

/**
 * Narrow paged edit dialog: a header with the page title (and a back button on sub-pages) above
 * one scrolling page. `fill` gives the dialog a fixed height for pages that stretch, such as Memory.
 */
export function EditDialogPageShell<TValues extends FieldValues>({
  open,
  onOpenChange,
  form,
  page,
  title,
  onBack,
  rootError,
  setDialogContentElement,
  guardDismiss,
  fill = false,
  children
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  form: UseFormReturn<TValues>
  /** The current page's id; a change scrolls back to the top. */
  page: string
  title: string
  onBack?: () => void
  rootError?: string
  setDialogContentElement: (element: HTMLDivElement | null) => void
  guardDismiss?: boolean
  fill?: boolean
  children: ReactNode
}) {
  const { t } = useTranslation()
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [page])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={setDialogContentElement}
        guardDismiss={guardDismiss}
        size="xl"
        className={cn(
          // Narrows with the window instead of filling a small one edge to edge.
          'flex max-h-[min(720px,88vh)] flex-col gap-0 p-0 sm:max-w-[min(720px,85vw)]',
          fill && 'h-[min(720px,88vh)]',
          resourceDialogCloseButtonClassName
        )}>
        <Form {...form}>
          {/* Clipping lives on the form, not DialogContent: the dialog's transform makes it the
              containing block for portaled fixed poppers, which overflow-hidden would clip. */}
          <form
            id="resource-edit-dialog-form"
            onSubmit={(event) => event.preventDefault()}
            className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[inherit]">
            <div className={resourceDialogHeaderClassName}>
              {onBack ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('common.back')}
                  onClick={onBack}
                  className="-my-1 -ml-2 size-6 min-h-0 rounded-md text-muted-foreground shadow-none hover:bg-accent hover:text-foreground">
                  <ChevronLeft className="size-4" />
                </Button>
              ) : null}
              <DialogTitle className={resourceDialogTitleClassName}>{title}</DialogTitle>
            </div>
            <ScrollArea
              className="min-h-0 flex-1"
              viewportProps={{
                ref: scrollRef,
                tabIndex: 0,
                role: 'region',
                'aria-label': title
              }}
              contentProps={{ className: cn('px-5 pt-4 pb-2', fill && 'flex h-full flex-col') }}>
              {children}
            </ScrollArea>
            <div className="flex min-h-5 shrink-0 items-center px-5 pb-3" aria-live="polite">
              {rootError ? <p className="text-destructive text-xs">{rootError}</p> : null}
            </div>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}

/**
 * The identity block atop the settings page: a large avatar, the name and description as borderless
 * inputs, then the model. The name is required and an empty one shows the message.
 */
export function EditIdentityHeader({
  form,
  avatar,
  namePlaceholder,
  descriptionPlaceholder,
  model
}: {
  form: UseFormReturn<any>
  avatar: ReactNode
  namePlaceholder: string
  descriptionPlaceholder: string
  model: ReactNode
}) {
  const { t } = useTranslation()

  return (
    <div className="flex flex-col items-center gap-3">
      <div className="flex w-full flex-col items-center">
        {avatar}
        <FormField
          control={form.control}
          name="name"
          rules={{ validate: (value: string) => value.trim().length > 0 || t('common.required_field') }}
          render={({ field }) => (
            <FormItem className="mt-3 w-full gap-1">
              <FormControl>
                <Input
                  {...field}
                  aria-label={t('common.name')}
                  placeholder={namePlaceholder}
                  className={cn(inlineInputClassName, 'h-9 font-semibold text-lg md:text-lg')}
                />
              </FormControl>
              <FormMessage className="text-center text-xs" />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="description"
          render={({ field }) => (
            <FormItem className="w-full">
              <FormControl>
                <Input
                  {...field}
                  aria-label={t('common.description')}
                  placeholder={descriptionPlaceholder}
                  className={cn(inlineInputClassName, 'h-7 text-[13px] text-muted-foreground md:text-[13px]')}
                />
              </FormControl>
            </FormItem>
          )}
        />
      </div>
      <div className="min-w-0 max-w-full">{model}</div>
    </div>
  )
}

/** A titled group of settings rows in a lightly bordered card without dividers. */
export function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <div className="mb-1.5 px-1 text-muted-foreground text-xs">{title}</div>
      <div className="rounded-xl border border-border-subtle px-3.5 py-1.5">{children}</div>
    </section>
  )
}

/** One settings row: the name (and an optional hint) on the left, the control on the right. */
export function SettingsRow({
  label,
  hint,
  children,
  below
}: {
  label: string
  hint?: string
  children?: ReactNode
  /** Revealed content under the row, such as a slider. */
  below?: ReactNode
}) {
  return (
    <div className="py-1.5">
      <div className="flex min-h-8 items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="text-foreground text-sm">{label}</div>
          {hint ? <div className="text-muted-foreground text-xs">{hint}</div> : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">{children}</div>
      </div>
      {below ? <div className="mt-2 mb-1">{below}</div> : null}
    </div>
  )
}

/** A row's drill-in link to its sub-page, showing a short summary such as `Enabled 2 / 5`. */
export function SettingsLinkButton({
  label,
  summary,
  onClick
}: {
  label: string
  summary?: string
  onClick: () => void
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-label={summary ? `${label}: ${summary}` : label}
      onClick={onClick}
      // One width for every summary, so a column of drill-in links lines up.
      className={cn(settingsPillClassName, 'max-w-60', summary && 'min-w-36')}>
      {summary ? <span className="truncate">{summary}</span> : null}
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
    </Button>
  )
}
