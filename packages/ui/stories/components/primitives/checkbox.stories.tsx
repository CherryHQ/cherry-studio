import type { Meta, StoryObj } from '@storybook/react'
import { Bell, Check, FileText, Mail, Shield, Star } from 'lucide-react'
import { useState } from 'react'

import { Checkbox, type CheckedState, ControlRow } from '@cherrystudio/ui'

const meta: Meta<typeof Checkbox> = {
  title: 'Components/Primitives/Checkbox',
  component: Checkbox,
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          'A checkbox component based on Radix UI, allowing users to select multiple options. Supports three sizes (sm, md, lg) as defined in the Figma design system.'
      }
    }
  },
  tags: ['autodocs'],
  argTypes: {
    disabled: {
      control: { type: 'boolean' },
      description: 'Whether the checkbox is disabled'
    },
    defaultChecked: {
      control: { type: 'boolean' },
      description: 'Default checked state'
    },
    checked: {
      control: { type: 'boolean' },
      description: 'Checked state in controlled mode'
    }
  }
}

export default meta
type Story = StoryObj<typeof meta>

// Default
export const Default: Story = {
  render: () => (
    <div className="flex flex-col gap-4">
      <ControlRow control={<Checkbox id="default1" />}>
        <span>Accept terms and conditions</span>
      </ControlRow>
      <ControlRow control={<Checkbox id="default2" />}>
        <span>Subscribe to newsletter</span>
      </ControlRow>
      <ControlRow control={<Checkbox id="default3" />}>
        <span>Enable notifications</span>
      </ControlRow>
    </div>
  )
}

// With Default Checked
export const WithDefaultChecked: Story = {
  render: () => (
    <div className="flex flex-col gap-4">
      <ControlRow control={<Checkbox id="checked1" defaultChecked />}>
        <span>Option 1 (Default Checked)</span>
      </ControlRow>
      <ControlRow control={<Checkbox id="checked2" />}>
        <span>Option 2</span>
      </ControlRow>
      <ControlRow control={<Checkbox id="checked3" defaultChecked />}>
        <span>Option 3 (Default Checked)</span>
      </ControlRow>
    </div>
  )
}

// Disabled
export const Disabled: Story = {
  render: () => (
    <div className="flex flex-col gap-4">
      <ControlRow control={<Checkbox id="disabled1" disabled />}>
        <span className="opacity-50">Disabled (Unchecked)</span>
      </ControlRow>
      <ControlRow control={<Checkbox id="disabled2" disabled defaultChecked />}>
        <span className="opacity-50">Disabled (Checked)</span>
      </ControlRow>
    </div>
  )
}

// Controlled
export const Controlled: Story = {
  render: function ControlledExample() {
    const [checked, setChecked] = useState<CheckedState>(false)

    return (
      <div className="flex flex-col gap-4">
        <ControlRow control={<Checkbox id="controlled" checked={checked} onCheckedChange={setChecked} />}>
          <span>Controlled checkbox</span>
        </ControlRow>
        <div className="text-sm text-muted-foreground">Current state: {checked ? 'Checked' : 'Unchecked'}</div>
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
        <div className="flex flex-col gap-2">
          <ControlRow control={<Checkbox id="size-sm-1" size="sm" />}>
            <span>Small checkbox</span>
          </ControlRow>
          <ControlRow control={<Checkbox id="size-sm-2" size="sm" defaultChecked />}>
            <span>Small checkbox (checked)</span>
          </ControlRow>
        </div>
      </div>

      <div>
        <p className="mb-3 text-sm text-muted-foreground">Medium (md) - Default</p>
        <div className="flex flex-col gap-2">
          <ControlRow control={<Checkbox id="size-md-1" size="md" />}>
            <span>Medium checkbox</span>
          </ControlRow>
          <ControlRow control={<Checkbox id="size-md-2" size="md" defaultChecked />}>
            <span>Medium checkbox (checked)</span>
          </ControlRow>
        </div>
      </div>

      <div>
        <p className="mb-3 text-sm text-muted-foreground">Large (lg)</p>
        <div className="flex flex-col gap-2">
          <ControlRow control={<Checkbox id="size-lg-1" size="lg" />}>
            <span>Large checkbox</span>
          </ControlRow>
          <ControlRow control={<Checkbox id="size-lg-2" size="lg" defaultChecked />}>
            <span>Large checkbox (checked)</span>
          </ControlRow>
        </div>
      </div>
    </div>
  )
}

// All States
export const AllStates: Story = {
  render: function AllStatesExample() {
    const [normalChecked, setNormalChecked] = useState<CheckedState>(false)
    const [checkedState, setCheckedState] = useState<CheckedState>(true)

    return (
      <div className="flex flex-col gap-6">
        {/* Normal State (Unchecked) */}
        <div>
          <p className="mb-2 text-sm text-muted-foreground">Normal State (Unchecked)</p>
          <ControlRow
            control={<Checkbox id="state-normal" checked={normalChecked} onCheckedChange={setNormalChecked} />}>
            <span>Unchecked Option</span>
          </ControlRow>
        </div>

        {/* Checked State */}
        <div>
          <p className="mb-2 text-sm text-muted-foreground">Checked State</p>
          <ControlRow
            control={<Checkbox id="state-checked" checked={checkedState} onCheckedChange={setCheckedState} />}>
            <span>Checked Option</span>
          </ControlRow>
        </div>

        {/* Disabled State (Unchecked) */}
        <div>
          <p className="mb-2 text-sm text-muted-foreground">Disabled State (Unchecked)</p>
          <ControlRow control={<Checkbox id="state-disabled-unchecked" disabled />}>
            <span className="opacity-50">Disabled (Unchecked)</span>
          </ControlRow>
        </div>

        {/* Disabled State (Checked) */}
        <div>
          <p className="mb-2 text-sm text-muted-foreground">Disabled State (Checked)</p>
          <ControlRow control={<Checkbox id="state-disabled-checked" disabled defaultChecked />}>
            <span className="opacity-50">Disabled (Checked)</span>
          </ControlRow>
        </div>

        {/* Error State */}
        <div>
          <p className="mb-2 text-sm text-muted-foreground">Error State</p>
          <ControlRow control={<Checkbox id="state-error" aria-invalid />}>
            <span>Required Field</span>
          </ControlRow>
          <p className="mt-1 text-xs text-destructive">This field is required</p>
        </div>
      </div>
    )
  }
}

// Real World Examples
export const RealWorldExamples: Story = {
  render: function RealWorldExample() {
    const [settings, setSettings] = useState({
      emailNotifications: true,
      pushNotifications: false,
      smsNotifications: false,
      newsletter: true
    })

    const [features, setFeatures] = useState({
      analytics: true,
      backup: false,
      security: true,
      api: false
    })

    return (
      <div className="flex flex-col gap-8">
        {/* Notification Settings */}
        <div>
          <h3 className="mb-3 text-sm font-semibold">Notification Preferences</h3>
          <div className="flex flex-col gap-3">
            <ControlRow
              className="gap-3"
              control={
                <Checkbox
                  id="notif-email"
                  checked={settings.emailNotifications}
                  onCheckedChange={(checked) => setSettings({ ...settings, emailNotifications: !!checked })}
                />
              }>
              <span className="flex items-center gap-2">
                <Mail className="size-4" />
                Email Notifications
              </span>
            </ControlRow>
            <ControlRow
              className="gap-3"
              control={
                <Checkbox
                  id="notif-push"
                  checked={settings.pushNotifications}
                  onCheckedChange={(checked) => setSettings({ ...settings, pushNotifications: !!checked })}
                />
              }>
              <span className="flex items-center gap-2">
                <Bell className="size-4" />
                Push Notifications
              </span>
            </ControlRow>
            <ControlRow
              className="gap-3"
              control={
                <Checkbox
                  id="notif-sms"
                  checked={settings.smsNotifications}
                  onCheckedChange={(checked) => setSettings({ ...settings, smsNotifications: !!checked })}
                />
              }>
              <span className="flex items-center gap-2">
                <FileText className="size-4" />
                SMS Notifications
              </span>
            </ControlRow>
            <ControlRow
              className="gap-3"
              control={
                <Checkbox
                  id="notif-newsletter"
                  checked={settings.newsletter}
                  onCheckedChange={(checked) => setSettings({ ...settings, newsletter: !!checked })}
                />
              }>
              <span className="flex items-center gap-2">
                <Star className="size-4" />
                Newsletter Subscription
              </span>
            </ControlRow>
          </div>
        </div>

        {/* Feature Toggles */}
        <div>
          <h3 className="mb-3 text-sm font-semibold">Feature Toggles</h3>
          <div className="flex flex-col gap-3">
            <ControlRow
              className="gap-3"
              control={
                <Checkbox
                  id="feature-analytics"
                  checked={features.analytics}
                  onCheckedChange={(checked) => setFeatures({ ...features, analytics: !!checked })}
                />
              }>
              <span>
                <span className="flex items-center gap-2 font-medium">
                  <Check className="size-4" />
                  Analytics
                </span>
                <span className="block text-xs text-muted-foreground">Track user behavior and app performance</span>
              </span>
            </ControlRow>
            <ControlRow
              className="gap-3"
              control={
                <Checkbox
                  id="feature-backup"
                  checked={features.backup}
                  onCheckedChange={(checked) => setFeatures({ ...features, backup: !!checked })}
                />
              }>
              <span>
                <span className="block font-medium">Automatic Backup</span>
                <span className="block text-xs text-muted-foreground">Backup data every 24 hours</span>
              </span>
            </ControlRow>
            <ControlRow
              className="gap-3"
              control={
                <Checkbox
                  id="feature-security"
                  checked={features.security}
                  onCheckedChange={(checked) => setFeatures({ ...features, security: !!checked })}
                />
              }>
              <span>
                <span className="flex items-center gap-2 font-medium">
                  <Shield className="size-4" />
                  Advanced Security
                </span>
                <span className="block text-xs text-muted-foreground">Enable two-factor authentication</span>
              </span>
            </ControlRow>
            <ControlRow
              className="gap-3"
              control={
                <Checkbox
                  id="feature-api"
                  checked={features.api}
                  onCheckedChange={(checked) => setFeatures({ ...features, api: !!checked })}
                />
              }>
              <span>
                <span className="block font-medium">API Access</span>
                <span className="block text-xs text-muted-foreground">Enable programmatic access</span>
              </span>
            </ControlRow>
          </div>
        </div>

        {/* Required Agreement */}
        <div>
          <h3 className="mb-3 text-sm font-semibold">
            Terms and Conditions <span className="text-destructive">*</span>
          </h3>
          <ControlRow control={<Checkbox id="terms" aria-invalid />}>
            <span>I agree to the terms and conditions</span>
          </ControlRow>
          <p className="mt-1 text-xs text-destructive">You must accept the terms and conditions to continue</p>
        </div>
      </div>
    )
  }
}

// Size Comparison
export const SizeComparison: Story = {
  render: () => (
    <div className="flex items-center gap-6">
      <div className="flex flex-col gap-4">
        <p className="text-xs font-medium text-muted-foreground">Unchecked</p>
        <div className="flex items-center gap-4">
          <div className="flex flex-col items-center gap-2">
            <Checkbox id="compare-sm-1" size="sm" />
            <span className="text-xs text-muted-foreground">sm</span>
          </div>
          <div className="flex flex-col items-center gap-2">
            <Checkbox id="compare-md-1" size="md" />
            <span className="text-xs text-muted-foreground">md</span>
          </div>
          <div className="flex flex-col items-center gap-2">
            <Checkbox id="compare-lg-1" size="lg" />
            <span className="text-xs text-muted-foreground">lg</span>
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-4">
        <p className="text-xs font-medium text-muted-foreground">Checked</p>
        <div className="flex items-center gap-4">
          <div className="flex flex-col items-center gap-2">
            <Checkbox id="compare-sm-2" size="sm" defaultChecked />
            <span className="text-xs text-muted-foreground">sm</span>
          </div>
          <div className="flex flex-col items-center gap-2">
            <Checkbox id="compare-md-2" size="md" defaultChecked />
            <span className="text-xs text-muted-foreground">md</span>
          </div>
          <div className="flex flex-col items-center gap-2">
            <Checkbox id="compare-lg-2" size="lg" defaultChecked />
            <span className="text-xs text-muted-foreground">lg</span>
          </div>
        </div>
      </div>
    </div>
  )
}

// Form Example
export const FormExample: Story = {
  render: function FormExample() {
    const [formData, setFormData] = useState({
      terms: false,
      privacy: false,
      marketing: false
    })

    const [submitted, setSubmitted] = useState(false)

    const handleSubmit = (e: React.FormEvent) => {
      e.preventDefault()
      setSubmitted(true)
    }

    return (
      <form onSubmit={handleSubmit} className="w-80 space-y-4">
        <h3 className="text-sm font-semibold">Account Registration</h3>

        <div className="space-y-3">
          <ControlRow
            as="div"
            className="leading-relaxed"
            control={
              <Checkbox
                id="form-terms"
                checked={formData.terms}
                onCheckedChange={(checked) => setFormData({ ...formData, terms: !!checked })}
                aria-invalid={submitted && !formData.terms}
              />
            }>
            <label htmlFor="form-terms" className="cursor-pointer">
              I agree to the{' '}
              <a href="#" className="text-primary hover:underline">
                Terms of Service
              </a>{' '}
              <span className="text-destructive">*</span>
            </label>
          </ControlRow>
          {submitted && !formData.terms && <p className="text-xs text-destructive">This field is required</p>}

          <ControlRow
            as="div"
            className="leading-relaxed"
            control={
              <Checkbox
                id="form-privacy"
                checked={formData.privacy}
                onCheckedChange={(checked) => setFormData({ ...formData, privacy: !!checked })}
                aria-invalid={submitted && !formData.privacy}
              />
            }>
            <label htmlFor="form-privacy" className="cursor-pointer">
              I acknowledge the{' '}
              <a href="#" className="text-primary hover:underline">
                Privacy Policy
              </a>{' '}
              <span className="text-destructive">*</span>
            </label>
          </ControlRow>
          {submitted && !formData.privacy && <p className="text-xs text-destructive">This field is required</p>}

          <ControlRow
            as="div"
            className="leading-relaxed"
            control={
              <Checkbox
                id="form-marketing"
                checked={formData.marketing}
                onCheckedChange={(checked) => setFormData({ ...formData, marketing: !!checked })}
              />
            }>
            <label htmlFor="form-marketing" className="cursor-pointer">
              I want to receive marketing emails and promotional offers
            </label>
          </ControlRow>
        </div>

        <button
          type="submit"
          className="w-full rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:bg-primary/90">
          Register
        </button>

        {submitted && formData.terms && formData.privacy && (
          <p className="text-sm text-green-600">Registration successful!</p>
        )}
      </form>
    )
  }
}

// Wrapping Labels across sizes and typography scales
export const WrappingLabels: Story = {
  render: () => (
    <div className="flex w-72 flex-col gap-5">
      <ControlRow className="text-xs leading-relaxed" control={<Checkbox size="sm" defaultChecked />}>
        <span>
          Small checkbox (`size="sm"`) with `text-xs leading-relaxed` stays centered on the first line even when the
          label wraps onto multiple lines.
        </span>
      </ControlRow>
      <ControlRow className="text-sm leading-snug" control={<Checkbox size="md" defaultChecked />}>
        <span>
          Medium checkbox (`size="md"`) with `text-sm leading-snug` stays centered on the first line without manual top
          margins.
        </span>
      </ControlRow>
      <ControlRow className="text-base leading-relaxed" control={<Checkbox size="lg" defaultChecked />}>
        <span>
          Large checkbox (`size="lg"`) with `text-base leading-relaxed` adapts automatically via `height: 1lh`.
        </span>
      </ControlRow>
    </div>
  )
}
