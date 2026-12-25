import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'Input'>> = {
  title: 'Gen UI/Input',
  tags: ['autodocs'],
  ...genUiMeta('Input')
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = { args: { name: 'city', label: 'Destination', placeholder: 'For example, Kyoto' } }

export const Multiline: Story = { args: { name: 'notes', label: 'Anything else', multiline: true } }
