import type { Meta, StoryObj } from '@storybook/react'
import { action } from 'storybook/actions'

import comparison from '@cherrystudio/gen-ui-protocol/fixtures/comparison.json'
import dashboard from '@cherrystudio/gen-ui-protocol/fixtures/dashboard.json'
import form from '@cherrystudio/gen-ui-protocol/fixtures/form.json'
import icons from '@cherrystudio/gen-ui-protocol/fixtures/icons.json'
import layout from '@cherrystudio/gen-ui-protocol/fixtures/layout.json'
import looseForm from '@cherrystudio/gen-ui-protocol/fixtures/loose-form.json'
import pictures from '@cherrystudio/gen-ui-protocol/fixtures/pictures.json'
import { GenUiRenderer } from '@cherrystudio/ui/gen-ui'

import { storyImagePath } from './gen-ui-story'

interface ExampleArgs {
  input: unknown
}

/** Complete UIs in the stored format; the protocol package ships them as regression fixtures. */
const meta: Meta<ExampleArgs> = {
  title: 'Gen UI/Examples',
  parameters: { controls: { disable: true } },
  render: ({ input }) => (
    <GenUiRenderer input={input} interactive onSend={action('send')} resolveImagePath={storyImagePath} />
  )
}

export default meta
type Story = StoryObj<typeof meta>

export const Layout: Story = { args: { input: layout } }

export const Comparison: Story = { args: { input: comparison } }

export const Dashboard: Story = { args: { input: dashboard } }

export const Form: Story = { args: { input: form } }

// Fields outside any Card get one around the whole UI.
export const LooseForm: Story = { args: { input: looseForm } }

export const Icons: Story = { args: { input: icons } }

export const Pictures: Story = { args: { input: pictures } }
