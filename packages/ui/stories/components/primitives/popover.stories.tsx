import type { Meta, StoryObj } from '@storybook/react'
import { CopyPlus, Edit, Trash2, UserPen } from 'lucide-react'
import { useState } from 'react'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  Input,
  Label,
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger
} from '@cherrystudio/ui'

const meta: Meta<typeof Popover> = {
  title: 'Components/Primitives/Popover',
  component: Popover,
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component: 'Displays rich content in a portal triggered by a button. Based on Radix UI Popover.'
      }
    }
  },
  tags: ['autodocs']
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline">Open popover</Button>
      </PopoverTrigger>
      <PopoverContent>
        <div className="grid gap-2">
          <h4 className="text-sm font-medium">Dimensions</h4>
          <p className="text-xs text-muted-foreground">Set the dimensions for the layer.</p>
        </div>
      </PopoverContent>
    </Popover>
  )
}

export const WithForm: Story = {
  render: () => (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline">Edit profile</Button>
      </PopoverTrigger>
      <PopoverContent className="w-80">
        <div className="grid gap-4">
          <div className="space-y-1">
            <h4 className="text-sm font-medium">Profile</h4>
            <p className="text-xs text-muted-foreground">Update your display name and handle.</p>
          </div>
          <div className="grid gap-3">
            <div className="grid grid-cols-3 items-center gap-2">
              <Label htmlFor="name">Name</Label>
              <Input id="name" defaultValue="Cherry" className="col-span-2 h-8" />
            </div>
            <div className="grid grid-cols-3 items-center gap-2">
              <Label htmlFor="handle">Handle</Label>
              <Input id="handle" defaultValue="@cherry" className="col-span-2 h-8" />
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

export const Placements: Story = {
  render: () => (
    <div className="grid grid-cols-2 gap-4">
      {(['top', 'bottom', 'left', 'right'] as const).map((side) => (
        <Popover key={side}>
          <PopoverTrigger asChild>
            <Button variant="outline" className="w-36">
              {side}
            </Button>
          </PopoverTrigger>
          <PopoverContent side={side} className="w-40">
            <p className="text-sm">Popover on {side}</p>
          </PopoverContent>
        </Popover>
      ))}
    </div>
  )
}

export const WithAnchor: Story = {
  render: () => (
    <Popover defaultOpen>
      <PopoverAnchor asChild>
        <div className="flex h-20 w-60 items-center justify-center rounded-md border border-dashed text-xs text-muted-foreground">
          Anchor area
        </div>
      </PopoverAnchor>
      <PopoverTrigger asChild>
        <Button variant="outline" className="mt-3">
          Trigger (detached)
        </Button>
      </PopoverTrigger>
      <PopoverContent side="bottom">Anchored to the dashed box above.</PopoverContent>
    </Popover>
  )
}

function CompactFilterMenu() {
  const [value, setValue] = useState('enabled')
  return (
    <DropdownMenu defaultOpen modal={false}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm">
          Filter
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-fit min-w-32 rounded-xl p-1.5">
        <DropdownMenuRadioGroup value={value} onValueChange={setValue}>
          <DropdownMenuRadioItem value="enabled" className="h-8 rounded-lg text-sm">
            Only enabled
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="disabled" className="h-8 rounded-lg text-sm">
            Only disabled
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="all" className="h-8 rounded-lg text-sm">
            All providers
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="agent" className="h-8 rounded-lg text-sm">
            Agent-capable
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export const CompactMenu: Story = {
  parameters: {
    docs: {
      description: {
        story:
          'Compact menu pattern. Width follows content via `w-fit` with a 128px floor (`min-w-32`), so short labels stay tight and long labels grow naturally. Menus use `DropdownMenu`, which provides `role="menu"`, arrow-key and typeahead navigation, and focus return. Do not build a menu from `Popover` + `MenuList`.'
      }
    }
  },
  render: () => (
    <div className="flex items-start gap-8">
      <CompactFilterMenu />

      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm">
            More actions
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-fit min-w-32 rounded-xl p-1.5">
          <DropdownMenuItem className="h-8 rounded-lg text-sm">
            <Edit size={14} />
            Edit
          </DropdownMenuItem>
          <DropdownMenuItem className="h-8 rounded-lg text-sm">
            <CopyPlus size={14} />
            Duplicate
          </DropdownMenuItem>
          <DropdownMenuItem className="h-8 rounded-lg text-sm">
            <UserPen size={14} />
            Model notes
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" className="h-8 rounded-lg text-sm">
            <Trash2 size={14} />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
