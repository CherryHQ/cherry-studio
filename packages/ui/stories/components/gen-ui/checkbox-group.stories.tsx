import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'CheckboxGroup'>> = {
  title: 'Gen UI/CheckboxGroup',
  tags: ['autodocs'],
  ...genUiMeta('CheckboxGroup')
}

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  args: { name: 'interests', label: 'Interests', options: ['Food', 'Museums', 'Hiking'], defaultValue: ['Food'] }
}
