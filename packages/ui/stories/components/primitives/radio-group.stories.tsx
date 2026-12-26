import type { Meta, StoryObj } from '@storybook/react'
import { Bell, Check, Moon, Palette, Sun } from 'lucide-react'
import { useState } from 'react'

import { ControlRow, RadioGroup, RadioGroupItem } from '@cherrystudio/ui'

const meta: Meta<typeof RadioGroup> = {
  title: 'Components/Primitives/RadioGroup',
  component: RadioGroup,
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          'A radio group component based on Radix UI, allowing users to select a single option from a set. Supports three sizes (sm, md, lg) as defined in the Figma design system.'
      }
    }
  },
  tags: ['autodocs'],
  argTypes: {
    disabled: {
      control: { type: 'boolean' },
      description: 'Whether the radio group is disabled'
    },
    defaultValue: {
      control: { type: 'text' },
      description: 'Default selected value'
    },
    value: {
      control: { type: 'text' },
      description: 'Value in controlled mode'
    },
    orientation: {
      control: { type: 'select' },
      options: ['horizontal', 'vertical'],
      description: 'The orientation of the radio group'
    }
  }
}

export default meta
type Story = StoryObj<typeof meta>

// Default
export const Default: Story = {
  render: () => (
    <RadioGroup defaultValue="option1">
      <ControlRow control={<RadioGroupItem value="option1" id="option1" />}>
        <span>Option 1</span>
      </ControlRow>
      <ControlRow control={<RadioGroupItem value="option2" id="option2" />}>
        <span>Option 2</span>
      </ControlRow>
      <ControlRow control={<RadioGroupItem value="option3" id="option3" />}>
        <span>Option 3</span>
      </ControlRow>
    </RadioGroup>
  )
}

// With Default Value
export const WithDefaultValue: Story = {
  render: () => (
    <RadioGroup defaultValue="option2">
      <ControlRow control={<RadioGroupItem value="option1" id="default-option1" />}>
        <span>Option 1</span>
      </ControlRow>
      <ControlRow control={<RadioGroupItem value="option2" id="default-option2" />}>
        <span>Option 2 (Default)</span>
      </ControlRow>
      <ControlRow control={<RadioGroupItem value="option3" id="default-option3" />}>
        <span>Option 3</span>
      </ControlRow>
    </RadioGroup>
  )
}

// Horizontal Layout
export const HorizontalLayout: Story = {
  render: () => (
    <RadioGroup defaultValue="option1" className="flex-row">
      <ControlRow control={<RadioGroupItem value="option1" id="h-option1" />}>
        <span>Option 1</span>
      </ControlRow>
      <ControlRow control={<RadioGroupItem value="option2" id="h-option2" />}>
        <span>Option 2</span>
      </ControlRow>
      <ControlRow control={<RadioGroupItem value="option3" id="h-option3" />}>
        <span>Option 3</span>
      </ControlRow>
    </RadioGroup>
  )
}

// Disabled
export const Disabled: Story = {
  render: () => (
    <RadioGroup disabled defaultValue="option1">
      <ControlRow control={<RadioGroupItem value="option1" id="disabled-option1" />}>
        <span className="opacity-50">Option 1 (Selected & Disabled)</span>
      </ControlRow>
      <ControlRow control={<RadioGroupItem value="option2" id="disabled-option2" />}>
        <span className="opacity-50">Option 2 (Disabled)</span>
      </ControlRow>
      <ControlRow control={<RadioGroupItem value="option3" id="disabled-option3" />}>
        <span className="opacity-50">Option 3 (Disabled)</span>
      </ControlRow>
    </RadioGroup>
  )
}

// Disabled Items
export const DisabledItems: Story = {
  render: () => (
    <RadioGroup defaultValue="option1">
      <ControlRow control={<RadioGroupItem value="option1" id="partial-option1" />}>
        <span>Option 1</span>
      </ControlRow>
      <ControlRow control={<RadioGroupItem value="option2" id="partial-option2" disabled />}>
        <span className="opacity-50">Option 2 (Disabled)</span>
      </ControlRow>
      <ControlRow control={<RadioGroupItem value="option3" id="partial-option3" />}>
        <span>Option 3</span>
      </ControlRow>
      <ControlRow control={<RadioGroupItem value="option4" id="partial-option4" disabled />}>
        <span className="opacity-50">Option 4 (Disabled)</span>
      </ControlRow>
    </RadioGroup>
  )
}

// With Descriptions
export const WithDescriptions: Story = {
  render: () => (
    <RadioGroup defaultValue="plan1" className="gap-4">
      <ControlRow className="gap-3" control={<RadioGroupItem value="plan1" id="plan1" />}>
        <span>
          <span className="block font-medium">Free Plan</span>
          <span className="block text-xs text-muted-foreground">Perfect for getting started</span>
        </span>
      </ControlRow>
      <ControlRow className="gap-3" control={<RadioGroupItem value="plan2" id="plan2" />}>
        <span>
          <span className="block font-medium">Pro Plan</span>
          <span className="block text-xs text-muted-foreground">For professional developers</span>
        </span>
      </ControlRow>
      <ControlRow className="gap-3" control={<RadioGroupItem value="plan3" id="plan3" />}>
        <span>
          <span className="block font-medium">Enterprise Plan</span>
          <span className="block text-xs text-muted-foreground">Advanced features for teams</span>
        </span>
      </ControlRow>
    </RadioGroup>
  )
}

// Controlled
export const Controlled: Story = {
  render: function ControlledExample() {
    const [value, setValue] = useState('option1')

    return (
      <div className="flex flex-col gap-4">
        <RadioGroup value={value} onValueChange={setValue}>
          <ControlRow control={<RadioGroupItem value="option1" id="controlled-option1" />}>
            <span>Option 1</span>
          </ControlRow>
          <ControlRow control={<RadioGroupItem value="option2" id="controlled-option2" />}>
            <span>Option 2</span>
          </ControlRow>
          <ControlRow control={<RadioGroupItem value="option3" id="controlled-option3" />}>
            <span>Option 3</span>
          </ControlRow>
        </RadioGroup>
        <div className="text-sm text-muted-foreground">Current value: {value}</div>
      </div>
    )
  }
}

// Sizes
export const Sizes: Story = {
  render: () => (
    <div className="flex flex-col gap-6">
      <div>
        <p className="mb-3 text-sm text-muted-foreground">Small (sm)</p>
        <RadioGroup defaultValue="sm1" className="gap-2">
          <ControlRow control={<RadioGroupItem value="sm1" id="size-sm-1" size="sm" />}>
            <span>Small Radio</span>
          </ControlRow>
          <ControlRow control={<RadioGroupItem value="sm2" id="size-sm-2" size="sm" />}>
            <span>Small Radio</span>
          </ControlRow>
        </RadioGroup>
      </div>

      <div>
        <p className="mb-3 text-sm text-muted-foreground">Medium (md) - Default</p>
        <RadioGroup defaultValue="md1">
          <ControlRow control={<RadioGroupItem value="md1" id="size-md-1" size="md" />}>
            <span>Medium Radio</span>
          </ControlRow>
          <ControlRow control={<RadioGroupItem value="md2" id="size-md-2" size="md" />}>
            <span>Medium Radio</span>
          </ControlRow>
        </RadioGroup>
      </div>

      <div>
        <p className="mb-3 text-sm text-muted-foreground">Large (lg)</p>
        <RadioGroup defaultValue="lg1">
          <ControlRow control={<RadioGroupItem value="lg1" id="size-lg-1" size="lg" />}>
            <span>Large Radio</span>
          </ControlRow>
          <ControlRow control={<RadioGroupItem value="lg2" id="size-lg-2" size="lg" />}>
            <span>Large Radio</span>
          </ControlRow>
        </RadioGroup>
      </div>
    </div>
  )
}

// All States
export const AllStates: Story = {
  render: function AllStatesExample() {
    const [normalValue, setNormalValue] = useState('')
    const [selectedValue, setSelectedValue] = useState('option2')

    return (
      <div className="flex flex-col gap-6">
        {/* Normal State */}
        <div>
          <p className="mb-2 text-sm text-muted-foreground">Normal State</p>
          <RadioGroup value={normalValue} onValueChange={setNormalValue}>
            <ControlRow control={<RadioGroupItem value="option1" id="state-normal-1" />}>
              <span>Unselected Option</span>
            </ControlRow>
          </RadioGroup>
        </div>

        {/* Selected State */}
        <div>
          <p className="mb-2 text-sm text-muted-foreground">Selected State</p>
          <RadioGroup value={selectedValue} onValueChange={setSelectedValue}>
            <ControlRow control={<RadioGroupItem value="option2" id="state-selected-2" />}>
              <span>Selected Option</span>
            </ControlRow>
          </RadioGroup>
        </div>

        {/* Disabled State */}
        <div>
          <p className="mb-2 text-sm text-muted-foreground">Disabled State</p>
          <RadioGroup disabled value={selectedValue}>
            <ControlRow control={<RadioGroupItem value="option2" id="state-disabled-2" />}>
              <span className="opacity-50">Disabled (Selected)</span>
            </ControlRow>
          </RadioGroup>
        </div>

        {/* Error State */}
        <div>
          <p className="mb-2 text-sm text-muted-foreground">Error State</p>
          <RadioGroup value="">
            <ControlRow control={<RadioGroupItem value="option1" id="state-error-1" aria-invalid />}>
              <span>Option (Required)</span>
            </ControlRow>
          </RadioGroup>
          <p className="mt-1 text-xs text-destructive">Please select an option</p>
        </div>
      </div>
    )
  }
}

// Real World Examples
export const RealWorldExamples: Story = {
  render: function RealWorldExample() {
    const [theme, setTheme] = useState('light')
    const [notifications, setNotifications] = useState('all')
    const [visibility, setVisibility] = useState('public')

    return (
      <div className="flex flex-col gap-8">
        {/* Theme Selection */}
        <div>
          <h3 className="mb-3 text-sm font-semibold">Theme Preference</h3>
          <RadioGroup value={theme} onValueChange={setTheme} className="gap-4">
            <ControlRow className="gap-3" control={<RadioGroupItem value="light" id="theme-light" />}>
              <span className="flex items-center gap-2">
                <Sun className="size-4" />
                Light Mode
              </span>
            </ControlRow>
            <ControlRow className="gap-3" control={<RadioGroupItem value="dark" id="theme-dark" />}>
              <span className="flex items-center gap-2">
                <Moon className="size-4" />
                Dark Mode
              </span>
            </ControlRow>
            <ControlRow className="gap-3" control={<RadioGroupItem value="system" id="theme-system" />}>
              <span className="flex items-center gap-2">
                <Palette className="size-4" />
                System Default
              </span>
            </ControlRow>
          </RadioGroup>
        </div>

        {/* Notification Settings */}
        <div>
          <h3 className="mb-3 text-sm font-semibold">Notification Settings</h3>
          <RadioGroup value={notifications} onValueChange={setNotifications} className="gap-4">
            <ControlRow className="gap-3" control={<RadioGroupItem value="all" id="notif-all" />}>
              <span>
                <span className="flex items-center gap-2 font-medium">
                  <Bell className="size-4" />
                  All Notifications
                </span>
                <span className="block text-xs text-muted-foreground">Receive all notifications and updates</span>
              </span>
            </ControlRow>
            <ControlRow className="gap-3" control={<RadioGroupItem value="important" id="notif-important" />}>
              <span>
                <span className="flex items-center gap-2 font-medium">
                  <Check className="size-4" />
                  Important Only
                </span>
                <span className="block text-xs text-muted-foreground">Only receive critical notifications</span>
              </span>
            </ControlRow>
            <ControlRow className="gap-3" control={<RadioGroupItem value="none" id="notif-none" />}>
              <span>
                <span className="block font-medium">None</span>
                <span className="block text-xs text-muted-foreground">Turn off all notifications</span>
              </span>
            </ControlRow>
          </RadioGroup>
        </div>

        {/* Visibility Settings */}
        <div>
          <h3 className="mb-3 text-sm font-semibold">Profile Visibility</h3>
          <RadioGroup value={visibility} onValueChange={setVisibility}>
            <ControlRow control={<RadioGroupItem value="public" id="vis-public" />}>
              <span>Public - Anyone can see your profile</span>
            </ControlRow>
            <ControlRow control={<RadioGroupItem value="friends" id="vis-friends" />}>
              <span>Friends Only - Only your friends can see</span>
            </ControlRow>
            <ControlRow control={<RadioGroupItem value="private" id="vis-private" />}>
              <span>Private - Only you can see</span>
            </ControlRow>
          </RadioGroup>
        </div>

        {/* Required Field Example */}
        <div>
          <h3 className="mb-3 text-sm font-semibold">
            Payment Method <span className="text-destructive">*</span>
          </h3>
          <RadioGroup value="">
            <ControlRow control={<RadioGroupItem value="credit" id="pay-credit" aria-invalid />}>
              <span>Credit Card</span>
            </ControlRow>
            <ControlRow control={<RadioGroupItem value="paypal" id="pay-paypal" aria-invalid />}>
              <span>PayPal</span>
            </ControlRow>
            <ControlRow control={<RadioGroupItem value="bank" id="pay-bank" aria-invalid />}>
              <span>Bank Transfer</span>
            </ControlRow>
          </RadioGroup>
          <p className="mt-1 text-xs text-destructive">Please select a payment method</p>
        </div>
      </div>
    )
  }
}

// Card Style
export const CardStyle: Story = {
  render: () => (
    <RadioGroup defaultValue="starter" className="gap-4">
      <ControlRow
        htmlFor="card-starter"
        className="gap-3 rounded-lg border border-input p-4 transition-colors hover:bg-accent/50 has-[:checked]:border-primary has-[:checked]:bg-accent"
        control={<RadioGroupItem value="starter" id="card-starter" />}>
        <div className="flex-1">
          <div className="font-semibold">Starter</div>
          <div className="text-xs text-muted-foreground">Best for individual use</div>
          <div className="mt-2 text-lg font-bold">$9/month</div>
        </div>
      </ControlRow>

      <ControlRow
        htmlFor="card-pro"
        className="gap-3 rounded-lg border border-input p-4 transition-colors hover:bg-accent/50 has-[:checked]:border-primary has-[:checked]:bg-accent"
        control={<RadioGroupItem value="pro" id="card-pro" />}>
        <div className="flex-1">
          <div className="font-semibold">Pro</div>
          <div className="text-xs text-muted-foreground">For professional developers</div>
          <div className="mt-2 text-lg font-bold">$29/month</div>
        </div>
      </ControlRow>

      <ControlRow
        htmlFor="card-enterprise"
        className="gap-3 rounded-lg border border-input p-4 transition-colors hover:bg-accent/50 has-[:checked]:border-primary has-[:checked]:bg-accent"
        control={<RadioGroupItem value="enterprise" id="card-enterprise" />}>
        <div className="flex-1">
          <div className="font-semibold">Enterprise</div>
          <div className="text-xs text-muted-foreground">For large teams</div>
          <div className="mt-2 text-lg font-bold">Custom pricing</div>
        </div>
      </ControlRow>
    </RadioGroup>
  )
}
