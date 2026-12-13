// Keep the title and actions on the conversation toolbar's center line.
export const workspacePaneHeaderClassName = 'my-0 h-(--navbar-height) min-w-0 pr-2 pl-4'

export const workspaceContentHeaderClassName =
  "relative my-0 h-(--navbar-height) min-w-0 after:pointer-events-none after:absolute after:inset-x-3 after:bottom-0 after:border-b-[0.5px] after:border-border after:content-['']"

export const workspaceMenuListClassName = 'flex flex-col gap-1 px-1.5 pb-2'

export const workspaceMenuItemClassName =
  'h-8 rounded-lg border-0 px-2.5 py-0 font-normal text-[13px] leading-5 text-foreground hover:bg-resource-list-row-hover focus-visible:bg-resource-list-row-hover focus-visible:inset-ring-1 focus-visible:inset-ring-ring data-[active=true]:bg-resource-list-row-selected data-[active=true]:font-medium data-[active=true]:text-resource-list-row-selected-foreground [&_svg]:size-4'

export const workspaceToolClassName =
  'rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground aria-pressed:bg-secondary aria-pressed:text-secondary-foreground data-[state=open]:bg-secondary data-[state=open]:text-secondary-foreground'
